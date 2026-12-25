// Heartbeat loop: decides which agents run next and on what.
import { all, get, run, setting, setSetting } from './db.mjs';
import { active, startRun } from './runner.mjs';
import { logActivity } from './ops.mjs';
import { publish } from './bus.mjs';
import { gate, agentOverBudget } from './gate.mjs';
import { runDueSchedules } from './schedules.mjs';
import { notify } from './notify.mjs';
import { pruneLogs } from './housekeeping.mjs';

const TICK_MS = Number(process.env.FOREMAN_TICK_MS) || 15000;
const PRIORITY_SQL = "CASE i.priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END";

// Next issue for an agent: open, assigned to it, in an active project (or none), not blocked/in review.
export function pickIssue(agentId) {
  return get(`SELECT i.* FROM issues i LEFT JOIN projects p ON p.id = i.project_id
              WHERE i.assignee_id = ? AND i.status IN ('todo','in_progress')
                AND (p.id IS NULL OR p.status = 'active')
                AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.issue_id = i.id AND a.status = 'pending')
              ORDER BY ${PRIORITY_SQL}, CASE i.status WHEN 'in_progress' THEN 0 ELSE 1 END, i.updated_at DESC LIMIT 1`, agentId);
}

function isPaused() {
  const until = setting('paused_until');
  if (!until) return false;
  if (new Date(until) > new Date()) return true;
  setSetting('paused_until', ''); setSetting('pause_reason', '');
  logActivity('foreman', 'resumed team', 'pause window ended');
  return false;
}

function minutesSince(sqlTime) {
  if (!sqlTime) return Infinity;
  return (Date.now() - new Date(sqlTime.replace(' ', 'T') + 'Z').getTime()) / 60e3;
}

function heartbeatDue(agent) { return minutesSince(agent.last_run_at) >= agent.heartbeat_min; }

// Highest-priority issue assigned to the agent that it hasn't started yet.
function pickQueued(agentId) {
  return get(`SELECT i.* FROM issues i LEFT JOIN projects p ON p.id = i.project_id
              WHERE i.assignee_id = ? AND i.status = 'todo' AND (p.id IS NULL OR p.status = 'active')
                AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.issue_id = i.id AND a.status = 'pending')
              ORDER BY ${PRIORITY_SQL}, i.id LIMIT 1`, agentId);
}

// Queued (todo) work starts soon after the agent's last run instead of waiting a whole heartbeat.
// Only never-started issues qualify, so an agent can't loop on an issue it left in progress.
function followupDue(agent) {
  const last = get('SELECT MAX(finished_at) AS t FROM runs WHERE agent_id = ?', agent.id)?.t;
  return minutesSince(last) >= (Number(setting('followup_min')) || 3);
}

const issueBusy = (issueId) => [...active.values()].some(r => r.issueId === issueId);

// The first queued wake that names an issue this agent can act on now. Wakes for issues that are
// cancelled, gone or in a paused project are dropped. Returns { issue, reason } and removes the
// wakes it covers (all of this agent's wakes for that issue).
function takeIssueWake(agent) {
  const wakes = all('SELECT * FROM wakes WHERE agent_id = ? AND issue_id IS NOT NULL ORDER BY id', agent.id);
  for (const w of wakes) {
    const issue = get(`SELECT i.*, p.status AS project_status FROM issues i LEFT JOIN projects p ON p.id = i.project_id WHERE i.id = ?`, w.issue_id);
    if (!issue || issue.status === 'cancelled' || (issue.project_status && issue.project_status !== 'active')) {
      run('DELETE FROM wakes WHERE id = ?', w.id);
      continue;
    }
    if (issueBusy(issue.id)) continue; // someone is on it right now; keep the wake for later
    const reasons = all('SELECT reason FROM wakes WHERE agent_id = ? AND issue_id = ? ORDER BY id', agent.id, issue.id).map(r => r.reason);
    run('DELETE FROM wakes WHERE agent_id = ? AND issue_id = ?', agent.id, issue.id);
    delete issue.project_status;
    return { issue, reason: [...new Set(reasons)].join('; ') };
  }
  return null;
}

// Working hours and spending limits. Says so once when a limit is reached, not on every tick.
let announced = null;
function gateClosed() {
  const g = gate();
  if (g?.kind === 'budget') {
    const id = `${g.reason.split(':')[0]} ${g.until}`;
    if (announced !== id) {
      announced = id;
      const until = new Date(g.until).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
      logActivity('foreman', 'stopped starting runs', `${g.reason}, until ${until}`);
      notify('paused', 'Foreman reached a spending limit', `${g.reason}. No new runs until ${until}.`, '#/settings');
    }
  }
  return !!g;
}

export function tick() {
  if (setting('team_running') !== '1') return;
  runDueSchedules();
  if (isPaused() || gateClosed()) return;
  const max = Number(setting('max_concurrent')) || 2;
  if (active.size >= max) return;
  const busy = new Set([...active.values()].map(r => r.agentId));
  // Woken agents first, then by longest idle.
  const agents = all('SELECT * FROM agents WHERE active = 1 ORDER BY wake_requested DESC, COALESCE(last_run_at, \'1970\') ASC');
  for (const agent of agents) {
    if (active.size >= max) break;
    if (busy.has(agent.id) || agentOverBudget(agent)) continue;

    // 1. A wake about a specific issue: run on exactly that issue.
    const w = agent.wake_requested ? takeIssueWake(agent) : null;
    if (w) { busy.add(agent.id); startRun(agent, w.issue, w.reason); continue; }

    // 2. A general wake (board "Wake" button) or the heartbeat: the agent's own best issue, or planning.
    const general = agent.wake_requested ? get('SELECT reason FROM wakes WHERE agent_id = ? AND issue_id IS NULL ORDER BY id LIMIT 1', agent.id) : null;
    const due = heartbeatDue(agent);
    if (general || due) {
      const issue = pickIssue(agent.id);
      const reason = general ? general.reason : (issue ? 'heartbeat' : 'planning heartbeat');
      if (issue && !issueBusy(issue.id)) {
        run('DELETE FROM wakes WHERE agent_id = ? AND issue_id IS NULL', agent.id);
        busy.add(agent.id); startRun(agent, issue, reason); continue;
      }
      if (!issue && agent.can_plan) {
        run('DELETE FROM wakes WHERE agent_id = ? AND issue_id IS NULL', agent.id);
        busy.add(agent.id); startRun(agent, null, reason); continue;
      }
      if (general) run('DELETE FROM wakes WHERE agent_id = ? AND issue_id IS NULL', agent.id); // nothing to do
    }

    // 3. Queued work: start the next never-started issue shortly after the last run.
    if (followupDue(agent)) {
      const queued = pickQueued(agent.id);
      if (queued && !issueBusy(queued.id)) { busy.add(agent.id); startRun(agent, queued, `next queued issue ${queued.key}`); continue; }
    }

    // Keep the woken flag in step with what's still queued (e.g. wakes waiting on a busy issue).
    if (agent.wake_requested && !get('SELECT 1 FROM wakes WHERE agent_id = ?', agent.id)) {
      run('UPDATE agents SET wake_requested = 0, wake_reason = NULL WHERE id = ?', agent.id);
    }
  }
}

export function startScheduler() {
  // Runs left 'running' by a previous server process can't be resumed.
  const stale = all("SELECT id FROM runs WHERE status = 'running'");
  for (const r of stale) run("UPDATE runs SET status = 'failed', error = 'server restarted during run', finished_at = datetime('now'), token = NULL WHERE id = ?", r.id);
  if (stale.length) logActivity('foreman', 'marked stale runs failed', `${stale.length} run(s) interrupted by restart`);
  setInterval(() => { try { tick(); } catch (e) { console.error('tick error', e); } }, TICK_MS);
  setTimeout(tick, 2000);
  const prune = () => { try { pruneLogs(); } catch (e) { console.error('prune error', e); } };
  setTimeout(prune, 60e3); setInterval(prune, 6 * 3600e3);
  publish('global', 'changed', { what: 'runs' });
}
