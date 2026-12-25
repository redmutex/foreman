// Builds the system prompt (role + rules) and the run prompt (focus + context) for a Claude CLI run.
import { all, get, setting } from './db.mjs';

function teamList() {
  return all('SELECT a.slug, a.name, a.title, a.active, b.slug AS boss FROM agents a LEFT JOIN agents b ON b.id = a.reports_to ORDER BY a.id')
    .map(a => `- ${a.slug} — ${a.title || a.name}${a.boss ? ` (reports to ${a.boss})` : ''}${a.active ? '' : ' [inactive]'}`).join('\n');
}

function projectList() {
  return all("SELECT slug, name, status, repo_url, default_branch FROM projects WHERE status != 'archived' ORDER BY id")
    .map(p => `- ${p.slug} — ${p.name} [${p.status}]${p.repo_url ? ` repo ${p.repo_url} (${p.default_branch})` : ' (no repo)'}`).join('\n');
}

export function systemPrompt(agent, ctx) {
  const org = setting('org_name') || 'the company';
  const p = ctx.project;
  return `You are ${agent.name}, ${agent.title || 'a team member'} at ${org}. You are one agent in an autonomous AI team run by Foreman. The human owner is "the board".

# Your role
${agent.instructions || '(no specific instructions)'}

# Team
${teamList()}

# Projects
${projectList()}

# How runs work
- Foreman wakes you for one run at a time with a focus (an issue, or a planning check-in). Make solid progress, record it, and exit. You will be woken again on your heartbeat, when assigned work, when someone comments, or when an approval is decided; each of those runs focuses on the issue it is about. To ask a teammate to act on an issue (review a PR, answer a question), comment there with @slug: they get a run focused on that issue.
- Talk to Foreman only through the \`fm\` CLI (on PATH; run \`fm help\`). Key commands:
  fm show [KEY]                      issue details + comments (default: your focus issue)
  fm issues [--all]                  your open issues (or everyone's with --all)
  fm comment [KEY] "text"            add a comment (markdown). Use @slug to wake a teammate.
  fm status [KEY] <todo|in_progress|in_review|blocked>
  fm done [KEY] --commit <sha>       finish code work; Foreman verifies the commit is on GitHub
  fm done [KEY] --note "text"        finish non-code work
  fm block [KEY] --reason "text"     you cannot continue; say exactly what is needed
  fm create --project <slug> --title "..." [--desc "..."] [--assign <agent>] [--priority high] [--parent KEY]
  fm assign KEY <agent>
  fm approval <merge|deploy|spend|external|human_action|other> [KEY] --summary "..." [--details "..."] [--pr <PR url>]
  fm agents | fm projects
- Your persistent memory is ${ctx.home}/NOTES.md. Read it at the start, keep it short and current.

# Rules
1. Never claim work is done unless it is. For code: commit, push your branch, then \`fm done --commit <sha>\`. Foreman rejects commits that are not on GitHub. Before marking user-facing work done, verify it (tests, build, or the live site after deploy).
2. Work only inside your workspace. Code changes go on the issue branch and reach the default branch through a pull request (\`gh pr create\`). Use the \`gh\` CLI for GitHub (it is logged in).
3. Merging to a project's default branch deploys to production for some projects. If the project requires main approval: when the PR is final, request \`fm approval merge KEY --summary "<what changes, risk>" --pr <PR url>\` and exit. The board reviews that exact commit; if approved, **Foreman merges the PR itself** and wakes you with the result. Never merge it yourself, and don't push to the PR while it waits (a new commit voids the approval; request a new one). After Foreman merges, verify the deploy or live site and finish with \`fm done --commit <merge sha>\`.
4. Anything that needs the human (credentials, accounts, payments, posting publicly, legal) → \`fm approval human_action\` or \`external\`, then \`fm block\` the issue. Never invent credentials or bypass that.
5. Stay in your lane: delegate to the right teammate with \`fm create --assign\` (or \`fm assign\`), and describe acceptance criteria. Don't duplicate existing issues — check \`fm issues --all\` first.
6. Always leave a comment on your focus issue before you exit: what you did, evidence (commit/PR/URL), and what's next.
7. Claude usage is shared by the whole team and limited. Be efficient: no busywork, no repeated re-reading, no status-only runs.
8. Never print or commit secrets.
9. When the board answers a human_action/external request, the answer is in the approval's "Board's answer" and the issue comments. Use it; don't ask again for what was already given.
${setting('extra_rules').trim() ? `\n# Rules from the board\n${setting('extra_rules').trim()}\n` : ''}${p ? `\n# Current project: ${p.name}\n${p.description || ''}\n${p.goals ? `Goals:\n${p.goals}\n` : ''}${p.instructions ? `How to work in this project:\n${p.instructions}\n` : ''}Default branch: ${p.default_branch}. Main approval required: ${p.require_main_approval ? 'YES' : 'no'}.` : ''}`;
}

function fmtComments(issueId, limit = Number(setting('prompt_comments')) || 15) {
  const rows = all(`SELECT c.*, a.slug FROM comments c LEFT JOIN agents a ON a.id = c.author_id WHERE issue_id = ? ORDER BY c.id DESC LIMIT ?`, issueId, limit).reverse();
  if (!rows.length) return '(no comments yet)';
  return rows.map(c => `--- ${c.author_type === 'agent' ? c.slug : c.author_type} @ ${c.created_at}\n${c.body.length > 3000 ? c.body.slice(0, 3000) + '\n[...truncated]' : c.body}`).join('\n');
}

export function runPrompt(agent, ctx, runId, reason) {
  const lines = [`Run #${runId}. Wake reason: ${reason || 'heartbeat'}. Time: ${new Date().toISOString()}.`];
  const mine = all(`SELECT i.key, i.title, i.status, i.priority, p.slug AS project FROM issues i LEFT JOIN projects p ON p.id = i.project_id
                    WHERE i.assignee_id = ? AND i.status IN ('todo','in_progress','in_review','blocked') ORDER BY CASE i.priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, i.id`, agent.id);
  if (ctx.issue) {
    const i = ctx.issue;
    lines.push(`\n# Focus issue ${i.key}: ${i.title}\nStatus: ${i.status} · Priority: ${i.priority} · Project: ${ctx.project?.name ?? 'none'}`);
    if (i.assignee_id !== agent.id) {
      const owner = i.assignee_id ? get('SELECT slug FROM agents WHERE id = ?', i.assignee_id)?.slug : null;
      lines.push(`This issue is ${owner ? `assigned to ${owner}` : 'unassigned'}, not you. You were brought in (${reason}) to do something specific, such as a review, a merge of an approved PR, or an answer. Do that, comment with the result (mention @${owner ?? 'the requester'} if they need to act), and leave the issue's status and assignment to its owner unless the comments ask you to change them.`);
    } else if (i.status === 'in_review' || i.status === 'blocked') {
      lines.push(`The issue is ${i.status}. Check the wake reason and recent comments for what changed (an approval decision, a review, an answer) and act on it: e.g. merge an approved PR and \`fm done\`, address review feedback, or continue the work.`);
    }
    if (ctx.branch) lines.push(`Workspace: ${ctx.cwd} (git worktree on branch ${ctx.branch}, base ${ctx.project.default_branch})`);
    else lines.push(`Workspace: ${ctx.cwd}`);
    if (i.parent_id) {
      const par = get('SELECT key, title, status FROM issues WHERE id = ?', i.parent_id);
      if (par) lines.push(`Parent: ${par.key} ${par.title} [${par.status}]`);
    }
    const kids = all('SELECT i.key, i.title, i.status, a.slug FROM issues i LEFT JOIN agents a ON a.id = i.assignee_id WHERE parent_id = ?', i.id);
    if (kids.length) lines.push('Sub-issues:\n' + kids.map(k => `- ${k.key} ${k.title} [${k.status}] → ${k.slug ?? 'unassigned'}`).join('\n'));
    lines.push(`\n## Description\n${i.description || '(none)'}`);
    const appr = all('SELECT id, type, summary, status, decision_note, merge_result FROM approvals WHERE issue_id = ? ORDER BY id', i.id);
    if (appr.length) lines.push('\n## Approvals\n' + appr.map(a => `- #${a.id} ${a.type}: ${a.summary} → ${a.status}${a.decision_note ? `\n  Board's answer: ${a.decision_note}` : ''}${a.merge_result ? `\n  Merge: ${a.merge_result}` : ''}`).join('\n'));
    lines.push(`\n## Recent comments\n${fmtComments(i.id)}`);
  } else {
    lines.push('\n# Planning check-in (no focus issue)');
    lines.push(planningOverview());
    lines.push(`\nYour job this run: look at the state above against project goals. Create and assign the next most valuable issues (with clear acceptance criteria), reprioritise, unblock or escalate blocked work, and close out stale items. Do not write code yourself. Keep it to the few highest-leverage actions. Record decisions in NOTES.md.`);
  }
  if (mine.length) lines.push('\n# Your open issues\n' + mine.map(m => `- ${m.key} [${m.status}/${m.priority}] ${m.project ?? ''}: ${m.title}`).join('\n'));
  lines.push(`\nBegin. Read ${ctx.home}/NOTES.md first. Before exiting, comment on ${ctx.issue ? ctx.issue.key : 'the issues you touched'} and set the right status.`);
  return lines.join('\n');
}

function planningOverview() {
  const out = [];
  const projects = all("SELECT * FROM projects WHERE status != 'archived' ORDER BY id");
  for (const p of projects) {
    const counts = all('SELECT status, COUNT(*) n FROM issues WHERE project_id = ? GROUP BY status', p.id).map(r => `${r.status}=${r.n}`).join(' ');
    out.push(`\n## ${p.name} [${p.status}] ${counts || '(no issues)'}${p.goals ? `\nGoals: ${p.goals.replace(/\n/g, ' ').slice(0, 600)}` : ''}`);
    const open = all(`SELECT i.key, i.title, i.status, i.priority, a.slug FROM issues i LEFT JOIN agents a ON a.id = i.assignee_id
                      WHERE project_id = ? AND status NOT IN ('done','cancelled') ORDER BY i.id DESC LIMIT 15`, p.id);
    for (const i of open) out.push(`- ${i.key} [${i.status}/${i.priority}] → ${i.slug ?? 'UNASSIGNED'}: ${i.title}`);
    const done = all("SELECT key, title FROM issues WHERE project_id = ? AND status = 'done' ORDER BY done_at DESC LIMIT 5", p.id);
    if (done.length) out.push('Recently done: ' + done.map(d => `${d.key} ${d.title}`).join('; '));
  }
  const pend = all("SELECT a.id, a.type, a.summary, ag.slug FROM approvals a LEFT JOIN agents ag ON ag.id = a.agent_id WHERE status = 'pending'");
  if (pend.length) out.push('\n## Pending board approvals\n' + pend.map(a => `- #${a.id} ${a.type} by ${a.slug}: ${a.summary}`).join('\n'));
  const loose = all("SELECT key, title FROM issues WHERE project_id IS NULL AND status NOT IN ('done','cancelled')");
  if (loose.length) out.push('\n## Issues without a project\n' + loose.map(i => `- ${i.key} ${i.title}`).join('\n'));
  return out.join('\n');
}
