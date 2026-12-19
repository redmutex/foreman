// Heartbeat loop: decides which agents run next and on what.
import { all, get, run, setting, setSetting } from './db.mjs';
import { active, startRun } from './runner.mjs';
import { logActivity } from './ops.mjs';
import { publish } from './bus.mjs';

const TICK_MS = 15000;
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

function heartbeatDue(agent) {
  if (!agent.last_run_at) return true;
  const last = new Date(agent.last_run_at.replace(' ', 'T') + 'Z');
  return Date.now() - last.getTime() >= agent.heartbeat_min * 60e3;
}

export function tick() {
  if (setting('team_running') !== '1' || isPaused()) return;
  const max = Number(setting('max_concurrent')) || 2;
  if (active.size >= max) return;
  const busy = new Set([...active.values()].map(r => r.agentId));
  // Woken agents first, then by longest idle.
  const agents = all('SELECT * FROM agents WHERE active = 1 ORDER BY wake_requested DESC, COALESCE(last_run_at, \'1970\') ASC');
  for (const agent of agents) {
    if (active.size >= max) break;
    if (busy.has(agent.id)) continue;
    const woken = !!agent.wake_requested;
    const due = heartbeatDue(agent);
    if (!woken && !due) continue;
    const issue = pickIssue(agent.id);
    if (issue && active.size < max && ![...active.values()].some(r => r.issueId === issue.id)) {
      busy.add(agent.id);
      startRun(agent, issue, woken ? agent.wake_reason || 'woken' : 'heartbeat');
    } else if (!issue && agent.can_plan && (due || woken)) {
      busy.add(agent.id);
      startRun(agent, null, woken ? agent.wake_reason || 'woken' : 'planning heartbeat');
    } else if (woken && !issue) {
      // Nothing actionable (e.g. woken for a blocked/in-review issue): clear the wake so it doesn't spin.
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
  publish('global', 'changed', { what: 'runs' });
}
