// Domain operations shared by the board API and the agent API.
// Every mutation logs activity and wakes whoever needs to react.
import { all, get, run, nextIssueKey } from './db.mjs';
import { publish } from './bus.mjs';
import { notify } from './notify.mjs';

export const STATUSES = ['backlog', 'todo', 'in_progress', 'in_review', 'blocked', 'done', 'cancelled'];
export const PRIORITIES = ['critical', 'high', 'medium', 'low'];
const OPEN = new Set(['backlog', 'todo', 'in_progress', 'in_review', 'blocked']);

export function actorName(type, id) {
  if (type === 'board') return 'board';
  if (type === 'system') return 'foreman';
  return get('SELECT slug FROM agents WHERE id = ?', id)?.slug ?? `agent#${id}`;
}

export function logActivity(actor, action, detail = '', issueId = null, runId = null) {
  run('INSERT INTO activity (actor, action, detail, issue_id, run_id) VALUES (?, ?, ?, ?, ?)', actor, action, String(detail).slice(0, 500), issueId, runId);
  publish('global', 'activity', { actor, action, detail, issueId, runId, ts: new Date().toISOString() });
}

// Queue a wake-up. With issueId, the agent's next run focuses on that issue (even if it's in review or
// assigned to someone else, e.g. a review request or an approval decision); without one it picks its own work.
export function wakeAgent(agentId, reason, issueId = null) {
  if (!agentId) return;
  const r = run('UPDATE agents SET wake_requested = 1, wake_reason = ? WHERE id = ? AND active = 1', String(reason).slice(0, 300), agentId);
  if (r.changes) run('INSERT INTO wakes (agent_id, issue_id, reason) VALUES (?, ?, ?)', agentId, issueId, String(reason).slice(0, 300));
  publish('global', 'changed', { what: 'agents' });
}

function touch(issueId) { run("UPDATE issues SET updated_at = datetime('now') WHERE id = ?", issueId); }

export function createIssue({ projectId, parentId = null, title, description = '', priority = 'medium', assigneeId = null, status, byType = 'board', byId = null }) {
  if (!title?.trim()) throw httpError(400, 'title is required');
  if (priority && !PRIORITIES.includes(priority)) throw httpError(400, `priority must be one of ${PRIORITIES.join(', ')}`);
  const st = status || (assigneeId ? 'todo' : 'backlog');
  if (!STATUSES.includes(st)) throw httpError(400, `status must be one of ${STATUSES.join(', ')}`);
  if (!projectId && parentId) projectId = get('SELECT project_id FROM issues WHERE id = ?', parentId)?.project_id;
  const key = nextIssueKey();
  const r = run(`INSERT INTO issues (key, project_id, parent_id, title, description, status, priority, assignee_id, created_by_type, created_by_id)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, key, projectId ?? null, parentId, title.trim(), description, st, priority, assigneeId, byType, byId);
  const id = Number(r.lastInsertRowid);
  logActivity(actorName(byType, byId), 'created issue', `${key}: ${title}`, id);
  if (assigneeId && !(byType === 'agent' && byId === assigneeId)) wakeAgent(assigneeId, `assigned ${key}`, id);
  publish('global', 'changed', { what: 'issues' });
  return get('SELECT * FROM issues WHERE id = ?', id);
}

export function updateIssue(issueId, patch, byType = 'board', byId = null) {
  const cur = get('SELECT * FROM issues WHERE id = ?', issueId);
  if (!cur) throw httpError(404, 'issue not found');
  const fields = {};
  for (const k of ['title', 'description', 'status', 'priority', 'assignee_id', 'project_id', 'parent_id', 'branch', 'commit_sha']) {
    if (patch[k] !== undefined) fields[k] = patch[k] === '' && k.endsWith('_id') ? null : patch[k];
  }
  if (fields.status && !STATUSES.includes(fields.status)) throw httpError(400, `status must be one of ${STATUSES.join(', ')}`);
  if (fields.priority && !PRIORITIES.includes(fields.priority)) throw httpError(400, `priority must be one of ${PRIORITIES.join(', ')}`);
  if (!Object.keys(fields).length) return cur;
  if (fields.status === 'done' && cur.status !== 'done') fields.done_at = new Date().toISOString();
  if (fields.status && fields.status !== 'blocked' && cur.status === 'blocked') fields.fail_count = 0;
  const sets = Object.keys(fields).map(k => `${k} = ?`).join(', ');
  run(`UPDATE issues SET ${sets}, updated_at = datetime('now') WHERE id = ?`, ...Object.values(fields), issueId);
  const who = actorName(byType, byId);
  const changes = Object.entries(fields).filter(([k]) => !['done_at', 'fail_count'].includes(k))
    .map(([k, v]) => `${k}=${k === 'assignee_id' ? actorName('agent', v) : String(v).slice(0, 60)}`).join(' ');
  logActivity(who, 'updated issue', `${cur.key} ${changes}`, issueId);

  // Wake rules
  if (fields.assignee_id && fields.assignee_id !== cur.assignee_id && !(byType === 'agent' && byId === fields.assignee_id)) {
    wakeAgent(fields.assignee_id, `assigned ${cur.key}`, issueId);
  }
  if (fields.status === 'done' && cur.status !== 'done' && cur.parent_id) {
    const parent = get('SELECT * FROM issues WHERE id = ?', cur.parent_id);
    if (parent?.assignee_id && OPEN.has(parent.status)) wakeAgent(parent.assignee_id, `sub-issue ${cur.key} done`, parent.id);
  }
  if (byType === 'board' && fields.status && ['todo', 'in_progress'].includes(fields.status) && cur.assignee_id) {
    wakeAgent(cur.assignee_id, `board moved ${cur.key} to ${fields.status}`, issueId);
  }
  if (fields.status && fields.status !== cur.status && byType !== 'board') {
    if (fields.status === 'blocked') notify('blocked', `${cur.key} is blocked`, cur.title, `#/issue/${cur.key}`);
    if (fields.status === 'done') notify('done', `${cur.key} is done`, cur.title, `#/issue/${cur.key}`);
  }
  publish('global', 'changed', { what: 'issues', id: issueId });
  return get('SELECT * FROM issues WHERE id = ?', issueId);
}

export function addComment(issueId, body, byType = 'board', byId = null, runId = null) {
  const issue = get('SELECT * FROM issues WHERE id = ?', issueId);
  if (!issue) throw httpError(404, 'issue not found');
  if (!body?.trim()) throw httpError(400, 'comment body is required');
  const r = run('INSERT INTO comments (issue_id, author_type, author_id, body, run_id) VALUES (?, ?, ?, ?, ?)', issueId, byType, byId, body, runId);
  touch(issueId);
  logActivity(actorName(byType, byId), 'commented', `${issue.key}: ${body.slice(0, 120)}`, issueId, runId);
  // Wake the assignee when someone else comments (board or another agent); @mentions wake that agent.
  if (issue.assignee_id && !(byType === 'agent' && byId === issue.assignee_id) && OPEN.has(issue.status)) {
    wakeAgent(issue.assignee_id, `new comment on ${issue.key} from ${actorName(byType, byId)}`, issueId);
  }
  for (const m of body.matchAll(/@([a-z][a-z0-9_-]+)/gi)) {
    const a = get('SELECT id FROM agents WHERE slug = ?', m[1].toLowerCase());
    if (a && !(byType === 'agent' && byId === a.id) && a.id !== issue.assignee_id) wakeAgent(a.id, `mentioned on ${issue.key} by ${actorName(byType, byId)}`, issueId);
  }
  publish('global', 'changed', { what: 'comments', id: issueId });
  return get('SELECT * FROM comments WHERE id = ?', Number(r.lastInsertRowid));
}

export function requestApproval({ issueId, agentId, runId, type, summary, details = '', prUrl = null, prHead = null }) {
  if (!summary?.trim()) throw httpError(400, 'summary is required');
  const r = run('INSERT INTO approvals (issue_id, agent_id, run_id, type, summary, details, pr_url, pr_head) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    issueId, agentId, runId, type, summary, details, prUrl, prHead);
  const issue = issueId ? get('SELECT key FROM issues WHERE id = ?', issueId) : null;
  logActivity(actorName('agent', agentId), 'requested approval', `${type}${issue ? ' on ' + issue.key : ''}: ${summary}`, issueId, runId);
  publish('global', 'changed', { what: 'approvals' });
  notify('approval', `${actorName('agent', agentId)} needs your approval${issue ? ` on ${issue.key}` : ''}`, summary, '#/approvals');
  return get('SELECT * FROM approvals WHERE id = ?', Number(r.lastInsertRowid));
}

// Types where the agent is waiting on the board for information or an action, so a bare "approved" is useless.
export const NEEDS_ANSWER = new Set(['human_action', 'external']);

export function checkDecision(a, approve, note = '') {
  if (!a) throw httpError(404, 'approval not found');
  if (a.status !== 'pending') throw httpError(409, `already ${a.status}`);
  if (!approve && !note?.trim()) throw httpError(400, 'give a reason when rejecting, so the agent knows what to change');
  if (approve && NEEDS_ANSWER.has(a.type) && !note?.trim()) throw httpError(400, 'this request needs your answer: write what you did or the information the agent asked for');
}

// mergeResult: { ok, text } from Foreman's own merge of an approved PR (merge approvals only).
export function decideApproval(id, approve, note = '', mergeResult = null) {
  const a = get('SELECT * FROM approvals WHERE id = ?', id);
  checkDecision(a, approve, note);
  const status = approve ? 'approved' : 'rejected';
  run("UPDATE approvals SET status = ?, decision_note = ?, merge_result = ?, decided_at = datetime('now') WHERE id = ?", status, note, mergeResult?.text ?? null, id);
  logActivity('board', `${status} approval`, `#${id} ${a.type}: ${a.summary}${note ? ' — ' + note : ''}`, a.issue_id);
  if (a.issue_id) {
    run('INSERT INTO comments (issue_id, author_type, body) VALUES (?, ?, ?)', a.issue_id, 'board',
      `Approval #${id} (${a.type}) **${status}**${note ? `: ${note}` : '.'}`);
    if (mergeResult) run('INSERT INTO comments (issue_id, author_type, body) VALUES (?, ?, ?)', a.issue_id, 'system', mergeResult.text);
    if (status === 'approved') {
      const issue = get('SELECT status FROM issues WHERE id = ?', a.issue_id);
      if (issue?.status === 'blocked') run("UPDATE issues SET status = 'todo', fail_count = 0, updated_at = datetime('now') WHERE id = ?", a.issue_id);
    }
  }
  const outcome = mergeResult ? (mergeResult.ok ? ' — Foreman merged the PR' : ' — but Foreman could NOT merge the PR (see comments)') : '';
  wakeAgent(a.agent_id, `approval #${id} (${a.type}) ${status}${outcome}`, a.issue_id);
  publish('global', 'changed', { what: 'approvals' });
  return get('SELECT * FROM approvals WHERE id = ?', id);
}

export function httpError(status, message) { const e = new Error(message); e.status = status; return e; }

export function issueView(issue) {
  if (!issue) return null;
  return {
    ...issue,
    project: issue.project_id ? get('SELECT id, slug, name FROM projects WHERE id = ?', issue.project_id) : null,
    assignee: issue.assignee_id ? get('SELECT id, slug, name FROM agents WHERE id = ?', issue.assignee_id) : null,
    parent: issue.parent_id ? get('SELECT id, key, title, status FROM issues WHERE id = ?', issue.parent_id) : null,
    children: all('SELECT id, key, title, status, assignee_id FROM issues WHERE parent_id = ? ORDER BY id', issue.id),
  };
}
