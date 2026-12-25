// Recurring issues: creates an issue on a schedule, e.g. "every Monday at 09:00: review dependencies".
import { all, get, run } from './db.mjs';
import { createIssue, httpError, logActivity, PRIORITIES } from './ops.mjs';
import { fromLocal, localParts, toSql } from './time.mjs';

export const FREQS = ['daily', 'weekdays', 'weekly', 'monthly'];

export function nextRun(s, after = new Date()) {
  const p = localParts(after), [h, m] = s.at.split(':').map(Number);
  for (let i = 0; i < 63; i++) {
    const t = fromLocal(p.y, p.mo, p.d + i, h, m);
    if (t <= after) continue;
    const day = new Date(Date.UTC(p.y, p.mo - 1, p.d + i)), dow = day.getUTCDay();
    if (s.freq === 'daily' || (s.freq === 'weekdays' && dow >= 1 && dow <= 5) || (s.freq === 'weekly' && dow === s.dow) || (s.freq === 'monthly' && day.getUTCDate() === s.dom)) return t;
  }
  return null;
}

export function saveSchedule(id, b) {
  const cur = id ? get('SELECT * FROM schedules WHERE id = ?', id) : { description: '', project_id: null, assignee_id: null, priority: 'medium', freq: 'weekly', at: '09:00', dow: 1, dom: 1, skip_if_open: 1, active: 1 };
  if (!cur) throw httpError(404, 'recurring issue not found');
  const s = { ...cur };
  for (const k of ['title', 'description', 'project_id', 'assignee_id', 'priority', 'freq', 'at', 'dow', 'dom', 'skip_if_open', 'active']) if (b[k] !== undefined) s[k] = b[k];
  s.title = String(s.title ?? '').trim(); s.dow = Number(s.dow); s.dom = Number(s.dom); s.skip_if_open = s.skip_if_open ? 1 : 0; s.active = s.active ? 1 : 0;
  if (!s.title) throw httpError(400, 'title is required');
  if (!FREQS.includes(s.freq)) throw httpError(400, `repeat must be one of ${FREQS.join(', ')}`);
  if (!PRIORITIES.includes(s.priority)) throw httpError(400, `priority must be one of ${PRIORITIES.join(', ')}`);
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s.at)) throw httpError(400, 'time must look like 09:00');
  if (!(s.dow >= 0 && s.dow <= 6)) throw httpError(400, 'pick a day of the week');
  if (!(Number.isInteger(s.dom) && s.dom >= 1 && s.dom <= 28)) throw httpError(400, 'day of the month must be 1 to 28');
  const v = [s.title, s.description ?? '', s.project_id ?? null, s.assignee_id ?? null, s.priority, s.freq, s.at, s.dow, s.dom, s.skip_if_open, s.active, toSql(nextRun(s))];
  if (id) run('UPDATE schedules SET title=?, description=?, project_id=?, assignee_id=?, priority=?, freq=?, at=?, dow=?, dom=?, skip_if_open=?, active=?, next_run_at=? WHERE id = ?', ...v, id);
  else id = Number(run('INSERT INTO schedules (title, description, project_id, assignee_id, priority, freq, at, dow, dom, skip_if_open, active, next_run_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', ...v).lastInsertRowid);
  return get('SELECT * FROM schedules WHERE id = ?', id);
}

// After a time zone change.
export function rescheduleAll() { for (const s of all('SELECT * FROM schedules')) run('UPDATE schedules SET next_run_at = ? WHERE id = ?', toSql(nextRun(s)), s.id); }

// Create the issue for one schedule now. Returns the issue, or null when the previous one is still open.
export function fire(s) {
  const last = s.last_issue_id ? get('SELECT key, status FROM issues WHERE id = ?', s.last_issue_id) : null;
  if (s.skip_if_open && last && !['done', 'cancelled'].includes(last.status)) {
    logActivity('foreman', 'skipped recurring issue', `${s.title}: ${last.key} is still open`, s.last_issue_id);
    return null;
  }
  const issue = createIssue({ projectId: s.project_id, title: s.title, description: s.description, priority: s.priority, assigneeId: s.assignee_id, byType: 'system' });
  run('UPDATE schedules SET last_issue_id = ? WHERE id = ?', issue.id, s.id);
  return issue;
}

// Missed times (server or team stopped) are caught up with one issue, not one per missed time.
export function runDueSchedules() {
  const due = all(`SELECT s.* FROM schedules s LEFT JOIN projects p ON p.id = s.project_id
                   WHERE s.active = 1 AND s.next_run_at <= datetime('now') AND (p.id IS NULL OR p.status = 'active')`);
  for (const s of due) { run('UPDATE schedules SET next_run_at = ? WHERE id = ?', toSql(nextRun(s)), s.id); fire(s); }
}
