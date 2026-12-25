// Foreman HTTP server: board API + agent API + SSE + static dashboard.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { parsePrUrl, prInfo, prDiff, mergeApprovedPr } from './lib/github.mjs';
import { ROOT, PORT, HOST, AUTH } from './lib/config.mjs';
import { all, get, run, setting, settings, setSetting, issueByKey, agentBySlug, projectBySlug } from './lib/db.mjs';
import { subscribe } from './lib/bus.mjs';
import * as ops from './lib/ops.mjs';
import { active, cancelRun } from './lib/runner.mjs';
import { startScheduler, tick } from './lib/scheduler.mjs';
import { commitOnRemote } from './lib/workspace.mjs';
import { SCHEMA, GROUPS, STATE_DEFAULTS, EFFORTS, MERGE_METHODS, normalizeSetting } from './lib/settings.mjs';
import { gate, spentSince } from './lib/gate.mjs';
import { dayStart, weekStart, offsetMs, timezone, toSql } from './lib/time.mjs';
import { saveSchedule, rescheduleAll, fire } from './lib/schedules.mjs';
import { sendWebhook } from './lib/notify.mjs';
import { exportConfig } from './lib/portable.mjs';
import { systemCheck } from './lib/check.mjs';

const { httpError } = ops;
const routes = [];
const route = (method, pattern, handler) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), handler });

// ---------- helpers ----------
async function body(req) {
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > 2e6) throw httpError(413, 'body too large'); }
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { throw httpError(400, 'invalid JSON'); }
}
function send(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}
function issueOr404(idOrKey) {
  const i = /^\d+$/.test(idOrKey) ? get('SELECT * FROM issues WHERE id = ?', Number(idOrKey)) : issueByKey(idOrKey);
  if (!i) throw httpError(404, `issue ${idOrKey} not found`);
  return i;
}
function agentId(v) {
  if (v === null || v === '' || v === undefined) return v === undefined ? undefined : null;
  if (/^\d+$/.test(String(v))) return Number(v);
  const a = agentBySlug(String(v)); if (!a) throw httpError(400, `unknown agent ${v}`); return a.id;
}
function projectId(v) {
  if (v === null || v === '' || v === undefined) return v === undefined ? undefined : null;
  if (/^\d+$/.test(String(v))) return Number(v);
  const p = projectBySlug(String(v)); if (!p) throw httpError(400, `unknown project ${v}`); return p.id;
}
function sse(req, res, channel, initial) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write(': connected\n\n');
  if (initial) initial(res);
  const unsub = subscribe(channel, res);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(ping); unsub(); });
}
const slugify = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// ---------- board API ----------
route('GET', '/api/overview', () => {
  return {
    settings: settingsView(),
    running: all(`SELECT r.id, r.started_at, r.reason, a.slug AS agent, i.key AS issue, i.title FROM runs r JOIN agents a ON a.id = r.agent_id
                  LEFT JOIN issues i ON i.id = r.issue_id WHERE r.status = 'running' ORDER BY r.id`),
    counts: all("SELECT status, COUNT(*) n FROM issues GROUP BY status"),
    pendingApprovals: get("SELECT COUNT(*) n FROM approvals WHERE status = 'pending'").n,
    blocked: all(`SELECT i.key, i.title, a.slug AS agent FROM issues i LEFT JOIN agents a ON a.id = i.assignee_id WHERE status = 'blocked' ORDER BY i.updated_at DESC LIMIT 10`),
    cost: {
      today: spentSince(dayStart()),
      week: spentSince(weekStart()),
    },
    activity: all('SELECT * FROM activity ORDER BY id DESC LIMIT 40'),
  };
});

// The stored settings plus `gate`: why no new runs may start right now (working hours, spending limit), or null.
const settingsView = () => ({ ...settings(), gate: gate() });
route('GET', '/api/settings', () => settingsView());
route('GET', '/api/settings/schema', () => ({ groups: GROUPS, settings: SCHEMA.map(({ pattern, ...s }) => s), serverTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone }));
route('PATCH', '/api/settings', async (req) => {
  const b = await body(req);
  const next = {};
  for (const [k, v] of Object.entries(b)) {
    try { next[k] = k in STATE_DEFAULTS ? String(v ?? STATE_DEFAULTS[k]) : normalizeSetting(k, v); }
    catch (e) { throw httpError(400, e.message); }
  }
  const changed = Object.keys(next).filter(k => next[k] !== setting(k));   // all valid: apply them together
  for (const k of changed) setSetting(k, next[k]);
  if (changed.includes('team_running')) ops.logActivity('board', next.team_running === '1' ? 'started team' : 'paused team');
  if (next.paused_until === '') ops.logActivity('board', 'cleared pause');
  const config = changed.filter(k => !(k in STATE_DEFAULTS));
  if (config.length) ops.logActivity('board', 'changed settings', config.map(k => SCHEMA.find(s => s.key === k).label).join(', '));
  if (changed.includes('timezone')) rescheduleAll();
  setTimeout(tick, 100);
  return settingsView();
});
route('GET', '/api/export', (req, params, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Disposition': 'attachment; filename="foreman-config.json"' });
  res.end(JSON.stringify(exportConfig(), null, 2) + '\n');
  return SKIP;
});
route('GET', '/api/check', () => systemCheck());
route('POST', '/api/notify/test', async () => {
  if (!setting('notify_url')) throw httpError(400, 'save a webhook address first');
  try { await sendWebhook({ event: 'test', title: 'Foreman test notification', text: 'Notifications from Foreman work.', link: '#/settings' }); }
  catch (e) { throw httpError(502, e.message); }
  return { ok: true };
});

route('GET', '/api/usage', (req) => {
  const days = Math.min(Math.max(Number(new URL(req.url, 'http://x').searchParams.get('days')) || 7, 1), 366);
  const since = toSql(dayStart(days - 1));
  const sums = 'COUNT(*) AS runs, COALESCE(SUM(r.cost_usd), 0) AS cost, COALESCE(SUM(r.output_tokens), 0) AS output_tokens, SUM(r.status IN (\'failed\', \'timeout\')) AS failed';
  const by = (select, join, group) => all(`SELECT ${select}, ${sums} FROM runs r ${join} WHERE r.started_at >= ? GROUP BY ${group} ORDER BY cost DESC`, since);
  return {
    days, timezone: timezone(), total: all(`SELECT ${sums} FROM runs r WHERE r.started_at >= ?`, since)[0],
    agents: by('a.slug, a.name, a.model, SUM(r.issue_id IS NULL) AS planning_runs', 'JOIN agents a ON a.id = r.agent_id', 'a.id'),
    projects: by("p.slug, COALESCE(p.name, 'No project') AS name", 'LEFT JOIN issues i ON i.id = r.issue_id LEFT JOIN projects p ON p.id = i.project_id', 'p.id'),
    issues: by('i.key, i.title', 'JOIN issues i ON i.id = r.issue_id', 'i.id').slice(0, 10),
    daily: all(`SELECT date(r.started_at, ?) AS day, ${sums} FROM runs r WHERE r.started_at >= ? GROUP BY day ORDER BY day DESC`, `${offsetMs(new Date()) / 60e3} minutes`, since),
  };
});

const scheduleSql = `SELECT s.*, p.name AS project, p.status AS project_status, a.slug AS assignee, i.key AS last_issue, i.status AS last_status FROM schedules s
                     LEFT JOIN projects p ON p.id = s.project_id LEFT JOIN agents a ON a.id = s.assignee_id LEFT JOIN issues i ON i.id = s.last_issue_id`;
const scheduleOr404 = (id) => get('SELECT * FROM schedules WHERE id = ?', Number(id)) ?? (() => { throw httpError(404, 'recurring issue not found'); })();
const scheduleBody = async (req) => { const b = await body(req); if ('project_id' in b) b.project_id = projectId(b.project_id); if ('assignee_id' in b) b.assignee_id = agentId(b.assignee_id); return b; };
route('GET', '/api/schedules', () => ({ timezone: timezone(), list: all(`${scheduleSql} ORDER BY s.active DESC, s.next_run_at`) }));
route('POST', '/api/schedules', async (req) => { const s = saveSchedule(null, await scheduleBody(req)); ops.logActivity('board', 'added recurring issue', s.title); return s; });
route('PATCH', '/api/schedules/:id', async (req, { id }) => { scheduleOr404(id); const s = saveSchedule(Number(id), await scheduleBody(req)); ops.logActivity('board', 'updated recurring issue', s.title); return s; });
route('DELETE', '/api/schedules/:id', (req, { id }) => { const s = scheduleOr404(id); run('DELETE FROM schedules WHERE id = ?', s.id); ops.logActivity('board', 'removed recurring issue', s.title); return { ok: true }; });
route('POST', '/api/schedules/:id/run', (req, { id }) => {
  const issue = fire(scheduleOr404(id));
  if (!issue) throw httpError(409, 'the previous issue is still open');
  setTimeout(tick, 100);
  return issue;
});

route('GET', '/api/projects', () => all(`SELECT p.*, (SELECT COUNT(*) FROM issues i WHERE i.project_id = p.id AND i.status NOT IN ('done','cancelled')) AS open_issues
                                         FROM projects p ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END, id`));
function checkProject(b) {
  if (b.merge_method && !MERGE_METHODS.includes(b.merge_method)) throw httpError(400, `merge method must be one of ${MERGE_METHODS.join(', ')}`);
  if (b.status && !['active', 'paused', 'archived'].includes(b.status)) throw httpError(400, 'status must be active, paused or archived');
}
route('POST', '/api/projects', async (req) => {
  const b = await body(req);
  if (!b.name) throw httpError(400, 'name is required');
  const slug = b.slug ? slugify(b.slug) : slugify(b.name);
  checkProject(b);
  run(`INSERT INTO projects (slug, name, repo_url, default_branch, status, description, goals, instructions, merge_method, require_main_approval) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    slug, b.name, b.repo_url || null, b.default_branch || 'main', b.status || 'active', b.description || '', b.goals || '', b.instructions || '', b.merge_method || '', b.require_main_approval === false || b.require_main_approval === 0 ? 0 : 1);
  ops.logActivity('board', 'created project', b.name);
  return projectBySlug(slug);
});
route('PATCH', '/api/projects/:id', async (req, { id }) => {
  const b = await body(req);
  const cur = get('SELECT * FROM projects WHERE id = ?', Number(id)); if (!cur) throw httpError(404, 'project not found');
  checkProject(b);
  const f = {};
  for (const k of ['name', 'repo_url', 'default_branch', 'status', 'description', 'goals', 'instructions', 'merge_method', 'require_main_approval']) if (b[k] !== undefined) f[k] = k === 'require_main_approval' ? (b[k] ? 1 : 0) : b[k];
  if (Object.keys(f).length) run(`UPDATE projects SET ${Object.keys(f).map(k => k + ' = ?').join(', ')}, updated_at = datetime('now') WHERE id = ?`, ...Object.values(f), cur.id);
  ops.logActivity('board', 'updated project', `${cur.name}: ${Object.keys(f).join(', ')}`);
  return get('SELECT * FROM projects WHERE id = ?', cur.id);
});

route('GET', '/api/agents', () => { const today = toSql(dayStart()); return all(`SELECT a.*, b.slug AS reports_to_slug,
     (SELECT COALESCE(SUM(cost_usd),0) FROM runs r WHERE r.agent_id = a.id AND r.started_at >= ?) AS cost_today,
     (SELECT COUNT(*) FROM issues i WHERE i.assignee_id = a.id AND i.status IN ('todo','in_progress','in_review','blocked')) AS open_issues,
     (SELECT COALESCE(SUM(cost_usd),0) FROM runs r WHERE r.agent_id = a.id AND r.started_at >= date('now','-7 days')) AS cost_week,
     (SELECT id FROM runs r WHERE r.agent_id = a.id AND r.status = 'running') AS running_run
     FROM agents a LEFT JOIN agents b ON b.id = a.reports_to ORDER BY a.id`, today); });
// Validates and converts the agent fields present in b.
function agentFields(b) {
  const f = {};
  const number = (k, label, min, max, whole = true) => {
    if (b[k] === undefined) return;
    const n = Number(b[k] === '' || b[k] === null ? 0 : b[k]);
    if (!Number.isFinite(n) || (whole && !Number.isInteger(n)) || n < min || n > max) throw httpError(400, `${label} must be ${whole ? 'a whole number' : 'an amount'} between ${min} and ${max}`);
    f[k] = n;
  };
  for (const k of ['name', 'title', 'instructions', 'disallowed_tools']) if (b[k] !== undefined) f[k] = String(b[k] ?? '');
  if (f.name !== undefined && !f.name.trim()) throw httpError(400, 'name is required');
  if (b.model !== undefined) { try { f.model = normalizeSetting('default_model', b.model); } catch { throw httpError(400, 'model must be an alias (opus, sonnet, haiku) or a full model name'); } }
  if (b.effort !== undefined) { f.effort = b.effort || ''; if (f.effort && !EFFORTS.includes(f.effort)) throw httpError(400, `effort must be one of ${EFFORTS.join(', ')}`); }
  number('heartbeat_min', 'heartbeat', 1, 100000); number('run_timeout_min', 'run time limit', 0, 720); number('daily_budget', 'daily limit', 0, 1e6, false);
  for (const k of ['can_plan', 'active']) if (b[k] !== undefined) f[k] = b[k] ? 1 : 0;
  if (b.reports_to !== undefined) f.reports_to = agentId(b.reports_to);
  return f;
}
route('POST', '/api/agents', async (req) => {
  const b = await body(req);
  if (!b.name) throw httpError(400, 'name is required');
  const f = { slug: slugify(b.slug || b.name), model: setting('default_model'), ...agentFields(b) };
  if (!f.slug) throw httpError(400, 'the slug needs letters or digits');
  if (agentBySlug(f.slug)) throw httpError(409, `there is already an agent called ${f.slug}`);
  run(`INSERT INTO agents (${Object.keys(f).join(', ')}) VALUES (${Object.keys(f).map(() => '?').join(', ')})`, ...Object.values(f));
  ops.logActivity('board', 'hired agent', `${f.slug} (${f.title || f.name})`);
  return agentBySlug(f.slug);
});
route('PATCH', '/api/agents/:id', async (req, { id }) => {
  const cur = get('SELECT * FROM agents WHERE id = ?', Number(id)); if (!cur) throw httpError(404, 'agent not found');
  const f = agentFields(await body(req));
  if (f.reports_to === cur.id) throw httpError(400, 'an agent can\'t report to itself');
  if (Object.keys(f).length) run(`UPDATE agents SET ${Object.keys(f).map(k => k + ' = ?').join(', ')} WHERE id = ?`, ...Object.values(f), cur.id);
  ops.logActivity('board', 'updated agent', `${cur.slug}: ${Object.keys(f).join(', ')}`);
  return get('SELECT * FROM agents WHERE id = ?', cur.id);
});
route('POST', '/api/agents/:id/wake', async (req, { id }) => {
  const b = await body(req);
  ops.wakeAgent(Number(id), b.reason || 'board wake-up');
  ops.logActivity('board', 'woke agent', get('SELECT slug FROM agents WHERE id = ?', Number(id))?.slug ?? id);
  setTimeout(tick, 100);
  return { ok: true };
});

route('GET', '/api/issues', (req) => {
  const q = new URL(req.url, 'http://x').searchParams;
  const where = [], p = [];
  if (q.get('project')) { where.push('i.project_id = ?'); p.push(projectId(q.get('project'))); }
  if (q.get('assignee')) { where.push('i.assignee_id = ?'); p.push(agentId(q.get('assignee'))); }
  if (q.get('status')) { const s = q.get('status').split(','); where.push(`i.status IN (${s.map(() => '?').join(',')})`); p.push(...s); }
  if (q.get('q')) { where.push('(i.title LIKE ? OR i.key LIKE ?)'); p.push(`%${q.get('q')}%`, `%${q.get('q')}%`); }
  return all(`SELECT i.*, a.slug AS assignee, pr.slug AS project, pr.name AS project_name FROM issues i
              LEFT JOIN agents a ON a.id = i.assignee_id LEFT JOIN projects pr ON pr.id = i.project_id
              ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY i.updated_at DESC LIMIT ${Number(q.get('limit')) || 500}`, ...p);
});
route('POST', '/api/issues', async (req) => {
  const b = await body(req);
  return ops.createIssue({ projectId: projectId(b.project_id ?? b.project), parentId: b.parent ? issueOr404(String(b.parent)).id : null,
    title: b.title, description: b.description, priority: b.priority, assigneeId: agentId(b.assignee_id ?? b.assignee), status: b.status });
});
route('GET', '/api/issues/:id', (req, { id }) => {
  const i = issueOr404(id);
  return {
    ...ops.issueView(i),
    comments: all('SELECT c.*, a.slug AS author FROM comments c LEFT JOIN agents a ON a.id = c.author_id WHERE issue_id = ? ORDER BY c.id', i.id),
    runs: all('SELECT r.id, r.status, r.started_at, r.finished_at, r.cost_usd, r.reason, a.slug AS agent FROM runs r JOIN agents a ON a.id = r.agent_id WHERE issue_id = ? ORDER BY r.id DESC', i.id),
    approvals: all('SELECT * FROM approvals WHERE issue_id = ? ORDER BY id', i.id),
  };
});
route('PATCH', '/api/issues/:id', async (req, { id }) => {
  const b = await body(req);
  const i = issueOr404(id);
  const patch = { ...b };
  if ('assignee' in b) { patch.assignee_id = agentId(b.assignee); delete patch.assignee; }
  if ('assignee_id' in b) patch.assignee_id = agentId(b.assignee_id);
  if ('project' in b) { patch.project_id = projectId(b.project); delete patch.project; }
  return ops.updateIssue(i.id, patch, 'board');
});
route('POST', '/api/issues/:id/comments', async (req, { id }) => {
  const b = await body(req);
  const c = ops.addComment(issueOr404(id).id, b.body, 'board');
  setTimeout(tick, 100);
  return c;
});

route('GET', '/api/runs', (req) => {
  const q = new URL(req.url, 'http://x').searchParams;
  const where = [], p = [];
  if (q.get('agent')) { where.push('r.agent_id = ?'); p.push(agentId(q.get('agent'))); }
  if (q.get('status')) { where.push('r.status = ?'); p.push(q.get('status')); }
  return all(`SELECT r.id, r.status, r.reason, r.started_at, r.finished_at, r.cost_usd, r.num_turns, r.model, r.error, a.slug AS agent, i.key AS issue, i.title AS issue_title
              FROM runs r JOIN agents a ON a.id = r.agent_id LEFT JOIN issues i ON i.id = r.issue_id
              ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY r.id DESC LIMIT ${Number(q.get('limit')) || 100}`, ...p);
});
route('GET', '/api/runs/:id', (req, { id }) => {
  const r = get(`SELECT r.*, a.slug AS agent, i.key AS issue, i.title AS issue_title FROM runs r JOIN agents a ON a.id = r.agent_id
                 LEFT JOIN issues i ON i.id = r.issue_id WHERE r.id = ?`, Number(id));
  if (!r) throw httpError(404, 'run not found');
  delete r.token;
  return { ...r, events: all('SELECT id, ts, kind, text FROM run_events WHERE run_id = ? ORDER BY id', r.id) };
});
route('POST', '/api/runs/:id/cancel', (req, { id }) => {
  if (!cancelRun(Number(id))) throw httpError(409, 'run is not active');
  ops.logActivity('board', 'cancelled run', `#${id}`, null, Number(id));
  return { ok: true };
});
route('GET', '/api/runs/:id/stream', (req, { id }, res) => { sse(req, res, `run:${Number(id)}`); return SKIP; });
route('GET', '/api/stream', (req, params, res) => { sse(req, res, 'global'); return SKIP; });

route('GET', '/api/approvals', (req) => {
  const st = new URL(req.url, 'http://x').searchParams.get('status');
  return all(`SELECT ap.*, a.slug AS agent, i.key AS issue, i.title AS issue_title FROM approvals ap LEFT JOIN agents a ON a.id = ap.agent_id
              LEFT JOIN issues i ON i.id = ap.issue_id ${st ? 'WHERE ap.status = ?' : ''} ORDER BY CASE ap.status WHEN 'pending' THEN 0 ELSE 1 END, ap.id DESC LIMIT 200`, ...(st ? [st] : []));
});
// Leaves the approval pending, so the board can approve once CI is green.
async function requireChecks(url) {
  let p;
  try { p = await prInfo(url, { fresh: true }); } catch (e) { throw httpError(502, `could not read the checks of ${url}: ${String(e.stderr || e.message).trim().slice(0, 300)}`); }
  if (p.state !== 'OPEN') return;
  if (p.checksFailed.length) throw httpError(409, `Not approved: checks are failing (${p.checksFailed.join(', ')}). You can turn this rule off in Settings.`);
  if (p.checksPending.length) throw httpError(409, `Not approved yet: checks are still running (${p.checksPending.join(', ')}). Try again when they finish.`);
}
route('POST', '/api/approvals/:id/approve', async (req, { id }) => {
  const b = await body(req);
  const a = get('SELECT * FROM approvals WHERE id = ?', Number(id));
  ops.checkDecision(a, true, b.note);
  // Merge approvals: Foreman merges the PR itself (pinned to the reviewed commit) before waking the agent.
  let mergeResult = null;
  if (a.type === 'merge' && a.pr_url) {
    if (setting('merge_requires_checks') === '1') await requireChecks(a.pr_url);
    const project = get('SELECT p.merge_method FROM issues i JOIN projects p ON p.id = i.project_id WHERE i.id = ?', a.issue_id);
    mergeResult = await mergeApprovedPr(a.pr_url, a.pr_head, project?.merge_method || setting('merge_method') || 'squash', { deleteBranch: setting('delete_merged_branch') === '1' });
  }
  const r = ops.decideApproval(Number(id), true, b.note, mergeResult);
  setTimeout(tick, 100);
  return { ...r, merge: mergeResult };
});
route('POST', '/api/approvals/:id/reject', async (req, { id }) => { const b = await body(req); const r = ops.decideApproval(Number(id), false, b.note); setTimeout(tick, 100); return r; });
// PR state and diff for merge approvals (dashboard review panel).
function approvalPr(id) {
  const a = get('SELECT * FROM approvals WHERE id = ?', Number(id));
  if (!a) throw httpError(404, 'approval not found');
  const url = a.pr_url || parsePrUrl(a.details, a.summary);
  if (!url) throw httpError(404, 'no pull request linked to this approval');
  return { a, url };
}
route('GET', '/api/approvals/:id/pr', async (req, { id }) => {
  const { a, url } = approvalPr(id);
  try { const info = await prInfo(url); return { ...info, requestedHead: a.pr_head, headChanged: !!(a.pr_head && info.head !== a.pr_head) }; }
  catch (e) { throw httpError(502, `could not read ${url} from GitHub: ${String(e.stderr || e.message).trim().slice(0, 300)}`); }
});
route('GET', '/api/approvals/:id/diff', async (req, { id }) => {
  const { url } = approvalPr(id);
  try { return { url, diff: await prDiff(url) }; }
  catch (e) { throw httpError(502, `could not get the diff: ${String(e.stderr || e.message).trim().slice(0, 300)}`); }
});

// ---------- agent API (Bearer = per-run token, valid only while the run is active) ----------
function agentCtx(req) {
  const tok = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!tok) throw httpError(401, 'missing run token');
  const r = get("SELECT * FROM runs WHERE token = ? AND status = 'running'", tok);
  if (!r) throw httpError(401, 'run token invalid or run finished');
  return { run: r, agent: get('SELECT * FROM agents WHERE id = ?', r.agent_id) };
}
function agentIssue(ctx, key) {
  if (key) return issueOr404(key);
  if (!ctx.run.issue_id) throw httpError(400, 'no focus issue for this run; pass an issue key');
  return get('SELECT * FROM issues WHERE id = ?', ctx.run.issue_id);
}
const mineSql = `SELECT i.key, i.title, i.status, i.priority, p.slug AS project, a.slug AS assignee FROM issues i
                 LEFT JOIN projects p ON p.id = i.project_id LEFT JOIN agents a ON a.id = i.assignee_id`;

route('GET', '/api/agent/me', (req) => { const c = agentCtx(req); return { agent: c.agent.slug, name: c.agent.name, run: c.run.id, issue: c.run.issue_id ? get('SELECT key FROM issues WHERE id = ?', c.run.issue_id).key : null }; });
route('GET', '/api/agent/issues', (req) => {
  const c = agentCtx(req); const allIssues = new URL(req.url, 'http://x').searchParams.get('all');
  return allIssues ? all(`${mineSql} WHERE i.status NOT IN ('done','cancelled') ORDER BY p.slug, i.id`)
                   : all(`${mineSql} WHERE i.assignee_id = ? AND i.status NOT IN ('done','cancelled') ORDER BY i.id`, c.agent.id);
});
route('GET', '/api/agent/issue', (req) => {
  const c = agentCtx(req); const i = agentIssue(c, new URL(req.url, 'http://x').searchParams.get('key'));
  return { ...ops.issueView(i), comments: all('SELECT c.created_at, c.author_type, a.slug AS author, c.body FROM comments c LEFT JOIN agents a ON a.id = c.author_id WHERE issue_id = ? ORDER BY c.id', i.id),
           approvals: all('SELECT id, type, summary, status, decision_note, pr_url, merge_result FROM approvals WHERE issue_id = ?', i.id) };
});
route('POST', '/api/agent/comment', async (req) => {
  const c = agentCtx(req); const b = await body(req);
  const i = agentIssue(c, b.key);
  ops.addComment(i.id, b.body, 'agent', c.agent.id, c.run.id); return { ok: true, issue: i.key };
});
route('POST', '/api/agent/status', async (req) => {
  const c = agentCtx(req); const b = await body(req); const i = agentIssue(c, b.key);
  if (b.status === 'done') throw httpError(400, 'use `fm done` to finish an issue');
  ops.updateIssue(i.id, { status: b.status }, 'agent', c.agent.id); return { ok: true, issue: i.key, status: b.status };
});
route('POST', '/api/agent/done', async (req) => {
  const c = agentCtx(req); const b = await body(req); const i = agentIssue(c, b.key);
  const project = i.project_id ? get('SELECT * FROM projects WHERE id = ?', i.project_id) : null;
  if (b.commit) {
    if (!project?.repo_url) throw httpError(400, 'this issue has no repo; use --note instead');
    const v = await commitOnRemote(project, b.commit);
    if (!v.ok) throw httpError(422, `NOT DONE: ${v.why}`);
    ops.updateIssue(i.id, { status: 'done', commit_sha: b.commit }, 'agent', c.agent.id);
    ops.addComment(i.id, `Done. Commit \`${b.commit}\` verified on origin (${v.branches.join(', ')}).${b.note ? '\n\n' + b.note : ''}`, 'agent', c.agent.id, c.run.id);
  } else {
    if (!b.note?.trim()) throw httpError(400, 'pass --commit <sha> for code work or --note "what was delivered" for non-code work');
    ops.updateIssue(i.id, { status: 'done' }, 'agent', c.agent.id);
    ops.addComment(i.id, `Done: ${b.note}`, 'agent', c.agent.id, c.run.id);
  }
  return { ok: true, issue: i.key, status: 'done' };   // worktree is cleaned up after the run ends (runner.finish)
});
route('POST', '/api/agent/block', async (req) => {
  const c = agentCtx(req); const b = await body(req); const i = agentIssue(c, b.key);
  if (!b.reason?.trim()) throw httpError(400, '--reason is required');
  ops.updateIssue(i.id, { status: 'blocked' }, 'agent', c.agent.id);
  ops.addComment(i.id, `Blocked: ${b.reason}`, 'agent', c.agent.id, c.run.id); return { ok: true, issue: i.key, status: 'blocked' };
});
route('POST', '/api/agent/create', async (req) => {
  const c = agentCtx(req); const b = await body(req);
  const parent = b.parent ? issueOr404(b.parent) : null;
  const i = ops.createIssue({ projectId: projectId(b.project) ?? parent?.project_id ?? null, parentId: parent?.id ?? null, title: b.title,
    description: b.description, priority: b.priority || 'medium', assigneeId: agentId(b.assign) ?? null, byType: 'agent', byId: c.agent.id });
  return { ok: true, issue: i.key };
});
route('POST', '/api/agent/assign', async (req) => {
  const c = agentCtx(req); const b = await body(req); const i = issueOr404(b.key);
  const patch = { assignee_id: agentId(b.agent) };
  if (['backlog', 'blocked', 'in_review'].includes(i.status)) patch.status = 'todo';
  ops.updateIssue(i.id, patch, 'agent', c.agent.id); return { ok: true, issue: i.key, assignee: b.agent };
});
route('POST', '/api/agent/approval', async (req) => {
  const c = agentCtx(req); const b = await body(req);
  const i = b.key ? issueOr404(b.key) : (c.run.issue_id ? get('SELECT * FROM issues WHERE id = ?', c.run.issue_id) : null);
  const type = b.type || 'other';
  let prUrl = null, prHead = null;
  if (type === 'merge') {
    prUrl = parsePrUrl(b.pr, b.details, b.summary);
    if (!prUrl) throw httpError(400, 'merge approvals need the pull request: fm approval merge KEY --summary "..." --pr <https://github.com/owner/repo/pull/N>');
    let info;
    try { info = await prInfo(prUrl, { fresh: true }); } catch (e) { throw httpError(400, `could not read ${prUrl} from GitHub: ${String(e.stderr || e.message).trim().slice(0, 300)}`); }
    if (info.state !== 'OPEN') throw httpError(409, `${prUrl} is ${info.state.toLowerCase()}; nothing to approve`);
    const dup = get("SELECT id FROM approvals WHERE status = 'pending' AND type = 'merge' AND pr_url = ?", prUrl);
    if (dup) throw httpError(409, `approval #${dup.id} for ${prUrl} is already pending`);
    prHead = info.head;
  }
  const a = ops.requestApproval({ issueId: i?.id ?? null, agentId: c.agent.id, runId: c.run.id, type, summary: b.summary, details: b.details, prUrl, prHead });
  const note = type === 'merge'
    ? `The board will review ${prUrl} at commit ${prHead.slice(0, 7)}. If approved, Foreman merges it itself and wakes you with the result. Do not merge it yourself, and don't push to it while waiting (a new commit voids the approval). Exit this run now.`
    : 'The board will decide; you will be woken with the decision and any answer. Exit this run if you cannot continue without it.';
  return { ok: true, approval: a.id, note };
});
route('GET', '/api/agent/agents', (req) => { agentCtx(req); return all('SELECT slug, name, title, active FROM agents ORDER BY id'); });
route('GET', '/api/agent/projects', (req) => { agentCtx(req); return all('SELECT slug, name, status, repo_url, default_branch, require_main_approval, goals FROM projects ORDER BY id'); });

// ---------- static ----------
const SKIP = Symbol('skip');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
function serveStatic(req, res) {
  const url = new URL(req.url, 'http://x');
  let p = path.normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, '');
  if (p === '/' || !path.extname(p)) p = '/index.html';
  const file = path.join(ROOT, 'public', p);
  if (!file.startsWith(path.join(ROOT, 'public'))) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

// Optional HTTP Basic auth for the dashboard + board API (FOREMAN_AUTH="user:password").
// The agent API (/api/agent/*) always uses per-run bearer tokens instead.
function boardAuthorized(req, pathname) {
  if (!AUTH || pathname.startsWith('/api/agent/')) return true;
  const m = /^Basic\s+(.+)$/i.exec(req.headers.authorization || '');
  if (!m) return false;
  const given = Buffer.from(Buffer.from(m[1], 'base64').toString('utf8'));
  const want = Buffer.from(AUTH);
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (!boardAuthorized(req, url.pathname)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Foreman"', 'Content-Type': 'text/plain' });
    return res.end('authentication required');
  }
  if (!url.pathname.startsWith('/api/')) return serveStatic(req, res);
  const r = routes.find(rt => rt.method === req.method && rt.re.test(url.pathname));
  if (!r) return send(res, 404, { error: 'not found' });
  try {
    const out = await r.handler(req, url.pathname.match(r.re).groups || {}, res);
    if (out !== SKIP) send(res, 200, out ?? { ok: true });
  } catch (e) {
    if (!e.status) console.error(e);
    if (!res.headersSent) send(res, e.status || 500, { error: e.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Foreman listening on http://${HOST}:${PORT}`);
  startScheduler();
});
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => {
  for (const id of active.keys()) cancelRun(id);
  setTimeout(() => process.exit(0), 1500);
});
