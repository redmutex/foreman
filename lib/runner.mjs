// Launches one Claude CLI run for an agent and records everything it does.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { get, run, setting, setSetting, runCost } from './db.mjs';
import { publish } from './bus.mjs';
import { logActivity, updateIssue, addComment } from './ops.mjs';
import { ensureIssueWorkspace, removeIssueWorkspace, agentHome } from './workspace.mjs';
import { notify } from './notify.mjs';
import { systemPrompt, runPrompt } from './prompts.mjs';
import { API_URL, BIN_DIR, LOGS_DIR, CLAUDE_BIN } from './config.mjs';

export const active = new Map(); // runId -> { child, agentId, issueId, cancelled }

fs.mkdirSync(LOGS_DIR, { recursive: true });

function claudeToken() {
  const file = setting('claude_token_file');
  if (!file) return '';
  try { return fs.readFileSync(file, 'utf8').trim(); } catch { return ''; }
}

function addEvent(runId, kind, text) {
  const t = String(text ?? '');
  const stored = t.length > 20000 ? t.slice(0, 20000) + `\n[... ${t.length - 20000} more chars]` : t;
  const r = run('INSERT INTO run_events (run_id, kind, text) VALUES (?, ?, ?)', runId, kind, stored);
  publish(`run:${runId}`, 'event', { id: Number(r.lastInsertRowid), kind, text: stored, ts: new Date().toISOString() });
}

// Turn one stream-json line into readable events.
function handleLine(runId, line, state) {
  let ev;
  try { ev = JSON.parse(line); } catch { addEvent(runId, 'stderr', line); return; }
  if (ev.type === 'system' && ev.subtype === 'init') {
    state.sessionId = ev.session_id;
    run('UPDATE runs SET session_id = ? WHERE id = ?', ev.session_id, runId);
    addEvent(runId, 'system', `session ${ev.session_id} · model ${ev.model} · cwd ${ev.cwd}`);
  } else if (ev.type === 'assistant') {
    const u = ev.message?.usage;
    if (u && !ev.parent_tool_use_id) state.context = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0);
    for (const c of ev.message?.content ?? []) {
      if (c.type === 'text' && c.text?.trim()) { addEvent(runId, 'assistant', c.text); state.lastText = c.text; }
      else if (c.type === 'tool_use') addEvent(runId, 'tool', `${c.name} ${summarizeInput(c.name, c.input)}`);
    }
  } else if (ev.type === 'user') {
    for (const c of ev.message?.content ?? []) {
      if (c.type === 'tool_result') {
        const body = Array.isArray(c.content) ? c.content.map(x => x.text ?? '').join('\n') : String(c.content ?? '');
        addEvent(runId, c.is_error ? 'tool_error' : 'tool_result', body.length > 4000 ? body.slice(0, 4000) + '\n[...]' : body);
      }
    }
  } else if (ev.type === 'result') {
    state.result = ev;
    const tail = `${ev.subtype} · ${ev.num_turns ?? 0} turns · $${(ev.total_cost_usd ?? 0).toFixed(3)}`;
    if (ev.is_error) addEvent(runId, 'error', `${ev.result ?? ev.errors?.join('\n') ?? ''}\n(${tail})`);
    else addEvent(runId, 'result', ev.result && ev.result !== state.lastText ? `${ev.result}\n(${tail})` : `finished: ${tail}`);
  }
}

function summarizeInput(name, input = {}) {
  if (name === 'Bash') return `$ ${input.command}`;
  if (['Read', 'Write', 'Edit'].includes(name)) return input.file_path ?? '';
  if (name === 'Grep' || name === 'Glob') return input.pattern ?? '';
  if (name === 'WebFetch' || name === 'WebSearch') return input.url ?? input.query ?? '';
  const s = JSON.stringify(input); return s.length > 300 ? s.slice(0, 300) + '…' : s;
}

// Detect account-level failures that should pause the whole team.
function accountProblem(text) {
  const t = String(text || '');
  if (/failed to authenticate|invalid api key|oauth token|authentication_error|401/i.test(t) && /auth/i.test(t)) return { kind: 'auth', msg: t.slice(0, 300) };
  if (/(usage|rate|session|weekly)[ -]limit|limit reached|out of extra usage|resets? (at|on|in)/i.test(t)) return { kind: 'limit', msg: t.slice(0, 300) };
  return null;
}

function parseReset(text) {
  // e.g. "resets 8pm (UTC)", "resets at 2026-12-20T20:00:00Z", "resets in 3 hours"
  const iso = text.match(/(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?Z?)/);
  if (iso) { const d = new Date(iso[1]); if (!isNaN(d)) return d; }
  const inH = text.match(/in (\d+) ?(hour|hr|h)/i); if (inH) return new Date(Date.now() + Number(inH[1]) * 3600e3);
  const inM = text.match(/in (\d+) ?(minute|min|m)\b/i); if (inM) return new Date(Date.now() + Number(inM[1]) * 60e3);
  const clock = text.match(/resets? (?:at )?(\d{1,2})(?::(\d{2}))? ?(am|pm)/i);
  if (clock) {
    let h = Number(clock[1]) % 12 + (clock[3].toLowerCase() === 'pm' ? 12 : 0);
    const d = new Date(); d.setUTCHours(h, Number(clock[2] || 0), 0, 0);
    if (d <= new Date()) d.setUTCDate(d.getUTCDate() + 1);
    return d;
  }
  return new Date(Date.now() + 60 * 60e3);
}

export async function startRun(agent, issue, reason) {
  const token = crypto.randomBytes(24).toString('hex');
  const r = run('INSERT INTO runs (agent_id, issue_id, status, reason, token, model) VALUES (?, ?, ?, ?, ?, ?)',
    agent.id, issue?.id ?? null, 'running', reason, token, agent.model);
  const runId = Number(r.lastInsertRowid);
  // Wakes this run consumes were removed by the scheduler; others stay queued for the next run.
  const left = get('SELECT reason FROM wakes WHERE agent_id = ? ORDER BY id DESC LIMIT 1', agent.id);
  run("UPDATE agents SET wake_requested = ?, wake_reason = ?, last_run_at = datetime('now') WHERE id = ?", left ? 1 : 0, left?.reason ?? null, agent.id);
  active.set(runId, { child: null, agentId: agent.id, issueId: issue?.id ?? null, cancelled: false });
  publish('global', 'changed', { what: 'runs' });
  logActivity(agent.slug, 'started run', `#${runId}${issue ? ' on ' + issue.key : ' (planning)'} — ${reason}`, issue?.id, runId);

  try {
    const home = agentHome(agent);
    const project = issue?.project_id ? get('SELECT * FROM projects WHERE id = ?', issue.project_id) : null;
    let cwd = home, branch = null;
    if (issue) {
      addEvent(runId, 'system', 'preparing workspace…');
      ({ cwd, branch } = await ensureIssueWorkspace(project, issue));
      if (branch && issue.branch !== branch) run('UPDATE issues SET branch = ? WHERE id = ?', branch, issue.id);
      if ((issue.status === 'todo' || issue.status === 'backlog') && issue.assignee_id === agent.id) updateIssue(issue.id, { status: 'in_progress' }, 'system');
    }
    run('UPDATE runs SET cwd = ? WHERE id = ?', cwd, runId);
    const ctx = { issue: issue ? get('SELECT * FROM issues WHERE id = ?', issue.id) : null, project, cwd, branch, home };
    const sessionKey = issue?.id ?? 0;
    const prior = get('SELECT session_id FROM sessions WHERE agent_id = ? AND issue_id = ?', agent.id, sessionKey);
    const resume = prior && !sessionTooLarge(prior.session_id) ? prior.session_id : null;
    if (prior && !resume) addEvent(runId, 'system', `starting a fresh session (the last one passed ${setting('session_max_ktokens')}k tokens)`);
    let outcome = await spawnClaude(runId, agent, ctx, token, reason, resume);
    if (outcome.resumeFailed) {
      run('DELETE FROM sessions WHERE agent_id = ? AND issue_id = ?', agent.id, sessionKey);
      addEvent(runId, 'system', 'previous session not found — starting a fresh one');
      outcome = await spawnClaude(runId, agent, ctx, token, reason, null);
    }
    if (outcome.state.sessionId) {
      run(`INSERT INTO sessions (agent_id, issue_id, session_id) VALUES (?, ?, ?)
           ON CONFLICT(agent_id, issue_id) DO UPDATE SET session_id = excluded.session_id, updated_at = datetime('now')`, agent.id, sessionKey, outcome.state.sessionId);
    }
    finish(runId, agent, issue, outcome);
  } catch (err) {
    addEvent(runId, 'error', err.stack || String(err));
    finish(runId, agent, issue, { status: 'failed', error: String(err.message || err), state: {} });
  }
}

// Long sessions make every later run more expensive. The agent's NOTES.md and the issue thread carry over.
function sessionTooLarge(sessionId) {
  const max = Number(setting('session_max_ktokens')) * 1000;
  if (!max) return false;
  const last = get('SELECT context_tokens FROM runs WHERE session_id = ? AND context_tokens > 0 ORDER BY id DESC LIMIT 1', sessionId);
  return (last?.context_tokens ?? 0) >= max;
}

function spawnClaude(runId, agent, ctx, token, reason, resumeId) {
  return new Promise((resolve) => {
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', agent.model,
      '--dangerously-skip-permissions', '--append-system-prompt', systemPrompt(agent, ctx), '--add-dir', ctx.home];
    if (resumeId) args.push('--resume', resumeId);
    const effort = agent.effort || setting('default_effort');
    if (effort) args.push('--effort', effort);
    const fallback = setting('fallback_model');
    if (fallback && fallback !== agent.model) args.push('--fallback-model', fallback);
    if (Number(setting('max_run_usd')) > 0) args.push('--max-budget-usd', setting('max_run_usd'));   // counts this run only, also when resuming
    if (agent.disallowed_tools?.trim()) args.push('--disallowedTools', agent.disallowed_tools.trim());
    const env = { ...process.env, PATH: `${BIN_DIR}:${process.env.PATH}`, FOREMAN_API: API_URL, FOREMAN_TOKEN: token,
      FOREMAN_RUN_ID: String(runId), FOREMAN_ISSUE: ctx.issue?.key ?? '', FOREMAN_AGENT: agent.slug, AGENT_HOME: ctx.home,
      GIT_TERMINAL_PROMPT: '0' };
    const tok = claudeToken();
    if (tok) env.CLAUDE_CODE_OAUTH_TOKEN = tok;
    for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'ANTHROPIC_API_KEY']) delete env[k];

    const rawLog = fs.createWriteStream(path.join(LOGS_DIR, `${runId}.jsonl`), { flags: 'a' });
    const child = spawn(CLAUDE_BIN, args, { cwd: ctx.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    const entry = active.get(runId); if (entry) entry.child = child;
    run('UPDATE runs SET pid = ? WHERE id = ?', child.pid, runId);
    addEvent(runId, 'system', `claude ${agent.model}${resumeId ? ' (resuming session)' : ''} in ${ctx.cwd}`);
    child.stdin.end(runPrompt(agent, ctx, runId, reason));

    const state = {};
    let stderr = '';
    readline.createInterface({ input: child.stdout }).on('line', (l) => { rawLog.write(l + '\n'); if (l.trim()) handleLine(runId, l, state); });
    child.stderr.on('data', (d) => { stderr += d; if (stderr.length > 20000) stderr = stderr.slice(-20000); });

    const timeoutMin = agent.run_timeout_min || Number(setting('run_timeout_min')) || 45;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; addEvent(runId, 'error', `run exceeded ${timeoutMin} min — stopping`); killTree(child); }, timeoutMin * 60e3);

    child.on('close', (code) => {
      clearTimeout(timer); rawLog.end();
      if (stderr.trim()) addEvent(runId, 'stderr', stderr.trim());
      const res = state.result;
      const overBudget = res?.subtype === 'error_max_budget_usd';
      const text = `${res?.result ?? ''}\n${stderr}`;
      const resumeFailed = !!resumeId && /no conversation found|session .*not found|could not resume/i.test(text);
      const cancelled = active.get(runId)?.cancelled;
      let status = 'succeeded';
      if (cancelled) status = 'cancelled';
      else if (timedOut) status = 'timeout';
      else if (code !== 0 || !res || res.is_error) status = 'failed';
      resolve({ status, code, state, resumeFailed, error: status === 'succeeded' ? null : (overBudget ? `stopped at the $${setting('max_run_usd')} limit for a single run` : res?.result || res?.errors?.join('; ') || stderr.trim().split('\n').pop() || `exit ${code}`).slice(0, 1000),
        problem: status === 'failed' && !overBudget ? accountProblem(text) : null });
    });
    child.on('error', (err) => { clearTimeout(timer); resolve({ status: 'failed', code: -1, state, error: String(err) }); });
  });
}

export function killTree(child) {
  try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} }
  setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 10000).unref();
}

function finish(runId, agent, issue, outcome) {
  const res = outcome.state?.result ?? {};
  const u = res.usage ?? {};
  // Claude reports the running total of a resumed session; this run's cost is what it added.
  const total = res.total_cost_usd ?? 0, sid = outcome.state?.sessionId;
  const before = sid ? get('SELECT session_cost_usd AS c FROM runs WHERE session_id = ? AND id < ? AND session_cost_usd > 0 ORDER BY id DESC LIMIT 1', sid, runId)?.c ?? 0 : 0;
  const cost = total ? runCost(total, before) : 0;
  run(`UPDATE runs SET status = ?, finished_at = datetime('now'), exit_code = ?, cost_usd = ?, session_cost_usd = ?, context_tokens = ?, input_tokens = ?, output_tokens = ?,
       num_turns = ?, summary = ?, error = ?, token = NULL WHERE id = ?`,
    outcome.status, outcome.code ?? null, cost, total, outcome.state?.context ?? 0,
    (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), u.output_tokens ?? 0,
    res.num_turns ?? 0, (outcome.state?.lastText ?? '').slice(0, 2000), outcome.error, runId);
  active.delete(runId);

  if (outcome.problem) {
    // Account-level problem: pause the team instead of burning retries.
    const until = outcome.problem.kind === 'limit' ? parseReset(outcome.problem.msg) : new Date(Date.now() + 6 * 3600e3);
    setSetting('paused_until', until.toISOString());
    setSetting('pause_reason', outcome.problem.kind === 'auth'
      ? `Claude authentication failed — check ${setting('claude_token_file') || 'the claude CLI login (claude auth login / claude setup-token)'}: ${outcome.problem.msg}`
      : `Claude usage limit: ${outcome.problem.msg}`);
    notify('paused', 'Foreman paused the team', setting('pause_reason'), '#/');
    logActivity('foreman', 'paused team', `${outcome.problem.kind} until ${until.toISOString()}`, issue?.id, runId);
  } else if (issue && ['failed', 'timeout'].includes(outcome.status)) {
    const n = (get('SELECT fail_count FROM issues WHERE id = ?', issue.id)?.fail_count ?? 0) + 1;
    run('UPDATE issues SET fail_count = ? WHERE id = ?', n, issue.id);
    notify('failed', `${agent.name}'s run ${outcome.status === 'timeout' ? 'timed out' : 'failed'}${issue ? ` on ${issue.key}` : ''}`, outcome.error ?? '', `#/run/${runId}`);
    if (n >= (Number(setting('max_failures')) || 3)) {
      updateIssue(issue.id, { status: 'blocked' }, 'system');
      addComment(issue.id, `Foreman: ${n} consecutive runs by ${agent.slug} failed (last: ${outcome.status}: ${String(outcome.error).slice(0, 300)}). Blocked until the board looks at it.`, 'system');
    }
  } else if (issue && outcome.status === 'succeeded') {
    run('UPDATE issues SET fail_count = 0 WHERE id = ?', issue.id);
  }
  if (issue) {
    // Drop the worktree of finished issues (kept if it has uncommitted changes).
    const now = get('SELECT * FROM issues WHERE id = ?', issue.id);
    if (['done', 'cancelled'].includes(now?.status)) {
      const project = now.project_id ? get('SELECT * FROM projects WHERE id = ?', now.project_id) : null;
      removeIssueWorkspace(project, now).catch(() => {});
    }
  }
  logActivity(agent.slug, `run ${outcome.status}`, `#${runId}${issue ? ' on ' + issue.key : ''}${cost ? ` · $${cost.toFixed(2)}` : ''}${outcome.error ? ' — ' + outcome.error.slice(0, 160) : ''}`, issue?.id, runId);
  publish(`run:${runId}`, 'done', { status: outcome.status });
  publish('global', 'changed', { what: 'runs' });
}

export function cancelRun(runId) {
  const entry = active.get(runId);
  if (!entry) return false;
  entry.cancelled = true;
  if (entry.child) killTree(entry.child);
  return true;
}
