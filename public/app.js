// Foreman dashboard — vanilla JS, hash routing, live updates over SSE.
const $ = (s, el = document) => el.querySelector(s);
const app = $('#app');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const STATUSES = ['backlog', 'todo', 'in_progress', 'in_review', 'blocked', 'done'];
const ALL_STATUSES = [...STATUSES, 'cancelled'];
const PRIORITIES = ['critical', 'high', 'medium', 'low'];
const MODELS = ['opus', 'sonnet', 'haiku'];
let cache = { agents: [], projects: [], settings: {} };
let current = { page: null, live: false, cleanup: null };

async function api(method, path, body) {
  const res = await fetch('/api' + path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}
function toast(msg, err = false) {
  const t = $('#toast'); t.textContent = msg; t.className = err ? 'err' : ''; clearTimeout(toast._t);
  toast._t = setTimeout(() => t.className = 'hidden', 4000);
}
async function act(fn, ok) { try { const r = await fn(); if (ok) toast(ok); return r; } catch (e) { toast(e.message, true); throw e; } }

const pill = (cls, text) => `<span class="pill ${cls}">${esc(text ?? cls)}</span>`;
const st = (s) => pill('s-' + s, s.replace('_', ' '));
const pr = (p) => pill('p-' + p, p);
function ago(ts) {
  if (!ts) return '—';
  const d = new Date(ts.includes('T') ? ts : ts.replace(' ', 'T') + 'Z');
  const s = Math.round((Date.now() - d) / 1000);
  if (s < 60) return `${s}s ago`; if (s < 3600) return `${Math.round(s / 60)}m ago`; if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return d.toLocaleDateString();
}
function dur(a, b) {
  if (!a) return '';
  const p = (t) => new Date(t.includes('T') ? t : t.replace(' ', 'T') + 'Z');
  const s = Math.round(((b ? p(b) : new Date()) - p(a)) / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}
const money = (n) => `$${Number(n || 0).toFixed(2)}`;
const md = (s) => `<div class="md">${esc(s).replace(/`([^`\n]+)`/g, '<code>$1</code>').replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
  .replace(/(https?:\/\/[^\s<)]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>').replace(/\b([A-Z]{2,6}-\d+)\b/g, '<a href="#/issue/$1">$1</a>')}</div>`;
const opts = (list, sel, blank) => (blank !== undefined ? `<option value="">${esc(blank)}</option>` : '') +
  list.map(o => { const [v, l] = Array.isArray(o) ? o : [o, o]; return `<option value="${esc(v)}" ${String(v) === String(sel ?? '') ? 'selected' : ''}>${esc(l)}</option>`; }).join('');
const agentOpts = (sel, blank = 'unassigned') => opts(cache.agents.map(a => [a.id, `${a.slug}${a.active ? '' : ' (inactive)'}`]), sel, blank);
const projectOpts = (sel, blank = 'no project') => opts(cache.projects.map(p => [p.id, p.name]), sel, blank);
const formData = (form) => Object.fromEntries(new FormData(form).entries());

async function loadCache() {
  [cache.agents, cache.projects, cache.settings] = await Promise.all([api('GET', '/agents'), api('GET', '/projects'), api('GET', '/settings')]);
  renderTeamState();
}

function renderTeamState() {
  const s = cache.settings;
  const paused = s.paused_until && new Date(s.paused_until) > new Date();
  const on = s.team_running === '1';
  $('#team-state').innerHTML = `<span class="switch"><span class="dot ${on ? (paused ? 'paused' : 'on') : ''}"></span>
    <span class="small">${on ? (paused ? 'Paused (limit)' : 'Team running') : 'Team stopped'}</span></span>
    <button class="${on ? '' : 'primary'}" id="team-toggle">${on ? 'Stop team' : 'Start team'}</button>`;
  $('#team-toggle').onclick = async () => {
    cache.settings = await act(() => api('PATCH', '/settings', { team_running: on ? '0' : '1' }), on ? 'Team stopped — running runs finish, no new ones start' : 'Team started');
    renderTeamState(); route();
  };
}

// ---------------- pages ----------------
const pages = {};

pages.overview = async () => {
  const o = await api('GET', '/overview');
  const s = o.settings; const paused = s.paused_until && new Date(s.paused_until) > new Date();
  const count = (k) => o.counts.find(c => c.status === k)?.n ?? 0;
  app.innerHTML = `
    ${s.team_running !== '1' ? `<div class="banner off">The team is <b>stopped</b>: no agent runs start until you press <b>Start team</b>. Runs use your Claude subscription.</div>` : ''}
    ${paused ? `<div class="banner">Paused until <b>${new Date(s.paused_until).toLocaleString()}</b> — ${esc(s.pause_reason)} <button id="unpause">Resume now</button></div>` : ''}
    <div class="grid">
      <div class="card"><div class="muted small">Running now</div><div class="stat">${o.running.length} <span class="muted small">/ ${esc(s.max_concurrent)} max</span></div></div>
      <div class="card"><div class="muted small">Open issues</div><div class="stat">${count('todo') + count('in_progress') + count('in_review') + count('backlog')}</div>
        <div class="small muted">${count('in_progress')} in progress · ${count('in_review')} in review · ${count('blocked')} blocked</div></div>
      <div class="card"><div class="muted small">Pending approvals</div><div class="stat">${o.pendingApprovals ? `<a href="#/approvals">${o.pendingApprovals}</a>` : 0}</div></div>
      <div class="card"><div class="muted small">Usage (API-equivalent)</div><div class="stat">${money(o.cost.today.c)}</div>
        <div class="small muted">${o.cost.today.n} runs today · ${money(o.cost.week.c)} / ${o.cost.week.n} runs this week</div></div>
    </div>
    <h2>Running</h2>
    ${o.running.length ? `<table><tr><th>Run</th><th>Agent</th><th>Issue</th><th>Reason</th><th>For</th></tr>${o.running.map(r => `
      <tr><td><a href="#/run/${r.id}">#${r.id}</a></td><td>${esc(r.agent)}</td><td>${r.issue ? `<a href="#/issue/${r.issue}">${r.issue}</a> ${esc(r.title)}` : '<span class="muted">planning</span>'}</td>
      <td class="small">${esc(r.reason)}</td><td>${dur(r.started_at)}</td></tr>`).join('')}</table>` : '<p class="muted">Nothing running.</p>'}
    ${o.blocked.length ? `<h2>Blocked</h2><table>${o.blocked.map(b => `<tr><td><a href="#/issue/${b.key}">${b.key}</a></td><td>${esc(b.title)}</td><td>${esc(b.agent ?? '')}</td></tr>`).join('')}</table>` : ''}
    <h2>Activity</h2>
    <div class="card feed">${o.activity.map(a => `<div><span class="muted small">${ago(a.ts)}</span> <b>${esc(a.actor)}</b> ${esc(a.action)} <span class="muted">${md(a.detail).replace(/^<div class="md">|<\/div>$/g, '')}</span>
      ${a.run_id ? ` <a class="small" href="#/run/${a.run_id}">run #${a.run_id}</a>` : ''}</div>`).join('') || '<span class="muted">No activity yet.</span>'}</div>`;
  $('#unpause')?.addEventListener('click', async () => { cache.settings = await act(() => api('PATCH', '/settings', { paused_until: '', pause_reason: '' }), 'Resumed'); renderTeamState(); route(); });
};
pages.overview.live = true;

pages.board = async (params) => {
  const q = new URLSearchParams(params.query || '');
  const qs = new URLSearchParams(); if (q.get('project')) qs.set('project', q.get('project')); if (q.get('assignee')) qs.set('assignee', q.get('assignee'));
  const issues = await api('GET', '/issues?' + qs);
  const showNew = q.get('new') === '1';
  app.innerHTML = `
    <div class="row spread"><h1>Board</h1><div class="row">
      <select id="f-project" style="width:auto">${projectOpts(q.get('project'), 'All projects')}</select>
      <select id="f-assignee" style="width:auto">${agentOpts(q.get('assignee'), 'Everyone')}</select>
      <button class="primary" id="new-btn">New issue</button></div></div>
    <form id="new-issue" class="card ${showNew ? '' : 'hidden'}" style="margin-bottom:14px">
      <div class="form">
        <div class="full"><label>Title</label><input name="title" required></div>
        <div><label>Project</label><select name="project_id">${projectOpts(q.get('project'))}</select></div>
        <div><label>Assignee</label><select name="assignee_id">${agentOpts('')}</select></div>
        <div><label>Priority</label><select name="priority">${opts(PRIORITIES, 'medium')}</select></div>
        <div class="full"><label>Description / acceptance criteria</label><textarea name="description"></textarea></div>
      </div><div class="row" style="margin-top:10px"><button class="primary">Create</button><span class="small muted">Assigning wakes the agent (when the team is running).</span></div>
    </form>
    <div class="board">${STATUSES.map(s => `<div class="col"><h4>${s.replace('_', ' ')} · ${issues.filter(i => i.status === s).length}</h4>
      ${issues.filter(i => i.status === s).slice(0, s === 'done' ? 25 : 200).map(i => `<a class="icard" href="#/issue/${i.key}">
        <div class="row spread"><span class="k">${i.key}${i.project ? ' · ' + esc(i.project_name) : ''}</span>${pr(i.priority)}</div>
        <div>${esc(i.title)}</div><div class="k">${esc(i.assignee ?? 'unassigned')} · ${ago(i.updated_at)}</div></a>`).join('')}</div>`).join('')}</div>`;
  const nav = () => { const p = new URLSearchParams(); if ($('#f-project').value) p.set('project', $('#f-project').value); if ($('#f-assignee').value) p.set('assignee', $('#f-assignee').value); location.hash = '#/board' + (p.toString() ? '?' + p : ''); };
  $('#f-project').onchange = nav; $('#f-assignee').onchange = nav;
  $('#new-btn').onclick = () => $('#new-issue').classList.toggle('hidden');
  $('#new-issue').onsubmit = async (e) => {
    e.preventDefault();
    const i = await act(() => api('POST', '/issues', formData(e.target)), 'Issue created');
    location.hash = '#/issue/' + i.key;
  };
};
pages.board.live = true;

pages.issue = async ({ id }) => {
  const i = await api('GET', '/issues/' + id);
  app.innerHTML = `
    <div class="row spread"><h1>${i.key}: ${esc(i.title)}</h1><div class="row">${st(i.status)} ${pr(i.priority)}</div></div>
    <div class="row small muted" style="margin-bottom:12px">
      ${i.project ? `Project <a href="#/project/${i.project.slug}">${esc(i.project.name)}</a> ·` : ''}
      ${i.parent ? `Parent <a href="#/issue/${i.parent.key}">${i.parent.key}</a> ·` : ''}
      ${i.branch ? `Branch <span class="mono">${esc(i.branch)}</span> ·` : ''}
      ${i.commit_sha ? `Commit <span class="mono">${esc(i.commit_sha)}</span> ·` : ''}
      created by ${esc(i.created_by_type === 'agent' ? (cache.agents.find(a => a.id === i.created_by_id)?.slug ?? 'agent') : i.created_by_type)} ${ago(i.created_at)}
    </div>
    <div class="card"><form id="edit" class="form">
      <div><label>Status</label><select name="status">${opts(ALL_STATUSES, i.status)}</select></div>
      <div><label>Assignee</label><select name="assignee_id">${agentOpts(i.assignee_id)}</select></div>
      <div><label>Priority</label><select name="priority">${opts(PRIORITIES, i.priority)}</select></div>
      <div><label>Project</label><select name="project_id">${projectOpts(i.project_id)}</select></div>
      <div class="full"><label>Title</label><input name="title" value="${esc(i.title)}"></div>
      <div class="full"><label>Description</label><textarea name="description" rows="6">${esc(i.description)}</textarea></div>
      <div class="full row"><button class="primary">Save</button></div></form></div>
    ${i.children.length ? `<h2>Sub-issues</h2><table>${i.children.map(c => `<tr><td><a href="#/issue/${c.key}">${c.key}</a></td><td>${esc(c.title)}</td><td>${st(c.status)}</td>
      <td>${esc(cache.agents.find(a => a.id === c.assignee_id)?.slug ?? '')}</td></tr>`).join('')}</table>` : ''}
    ${i.approvals.length ? `<h2>Approvals</h2>${i.approvals.slice().reverse().map(a => approvalCard({ ...a, issue: null })).join('')}` : ''}
    <h2>Conversation</h2>
    <div id="comments">${i.comments.map(c => `<div class="comment ${c.author_type}"><div class="row spread"><span class="who">${esc(c.author_type === 'agent' ? c.author : c.author_type === 'system' ? 'foreman' : 'board (you)')}</span>
      <span class="small muted">${ago(c.created_at)}${c.run_id ? ` · <a href="#/run/${c.run_id}">run #${c.run_id}</a>` : ''}</span></div>${md(c.body)}</div>`).join('') || '<p class="muted">No comments yet.</p>'}</div>
    <form id="comment" class="card"><textarea name="body" placeholder="Comment as the board — the assignee is woken. Use @slug to wake another agent."></textarea>
      <div class="row" style="margin-top:8px"><button class="primary">Comment</button></div></form>
    <h2>Runs</h2>
    ${i.runs.length ? `<table><tr><th>Run</th><th>Agent</th><th>Status</th><th>Started</th><th>Took</th><th>Cost</th></tr>${i.runs.map(r => `<tr><td><a href="#/run/${r.id}">#${r.id}</a></td><td>${esc(r.agent)}</td>
      <td>${st(r.status)}</td><td>${ago(r.started_at)}</td><td>${dur(r.started_at, r.finished_at)}</td><td>${money(r.cost_usd)}</td></tr>`).join('')}</table>` : '<p class="muted">No runs yet.</p>'}`;
  $('#edit').onsubmit = async (e) => { e.preventDefault(); await act(() => api('PATCH', '/issues/' + i.key, formData(e.target)), 'Saved'); route(); };
  $('#comment').onsubmit = async (e) => { e.preventDefault(); await act(() => api('POST', `/issues/${i.key}/comments`, formData(e.target)), 'Comment added'); route(); };
  wireApprovals();
};
pages.issue.live = true;

// ---------------- approvals: review panel + decision form ----------------
const NEEDS_ANSWER = ['human_action', 'external'];
function approvalCard(a) {
  const pending = a.status === 'pending';
  const isMerge = a.type === 'merge' && (a.pr_url || /github\.com\/[^\s]+\/pull\/\d+/.test(`${a.details} ${a.summary}`));
  const placeholder = NEEDS_ANSWER.includes(a.type)
    ? 'Your answer (required to approve): what you did, or the information the agent asked for. It goes to the agent.'
    : 'Note for the agent (optional to approve, required to reject).';
  return `<div class="card appr ${pending ? 'pending' : ''}" data-appr-id="${a.id}">
    <div class="row spread"><div>${pill('', '#' + a.id)} ${pill('t-' + a.type, a.type.replace('_', ' '))} ${st(a.status)}
      <span class="small muted">by ${esc(a.agent ?? cache.agents.find(x => x.id === a.agent_id)?.slug ?? 'agent')} · ${ago(a.created_at)}</span></div>
      ${a.issue ? `<a href="#/issue/${a.issue}">${a.issue}</a>` : ''}</div>
    ${a.issue_title ? `<div class="small muted">${esc(a.issue_title)}</div>` : ''}
    <div class="appr-summary">${md(a.summary)}</div>
    ${a.details ? `<details ${pending && !isMerge ? 'open' : ''}><summary>details</summary>${md(a.details)}</details>` : ''}
    ${isMerge && pending ? `<div class="prbox" data-pr="${a.id}"><span class="muted small">Loading pull request…</span></div>` : ''}
    ${pending ? `<form class="decide" data-id="${a.id}" data-type="${esc(a.type)}" data-merge="${isMerge && a.pr_url ? 1 : ''}">
        <textarea name="note" rows="${NEEDS_ANSWER.includes(a.type) ? 4 : 2}" placeholder="${esc(placeholder)}"></textarea>
        <div class="row" style="margin-top:8px"><button class="good" data-ok="1">${isMerge && a.pr_url ? 'Approve &amp; merge' : 'Approve'}</button><button class="bad">Reject</button>
        ${isMerge && a.pr_url ? '<span class="small muted">Foreman merges this exact commit, then wakes the agent.</span>' : ''}</div></form>`
      : `${a.decision_note ? `<div class="answer"><span class="small muted">Board ${a.status === 'rejected' ? '(reason)' : '(answer)'}:</span>${md(a.decision_note)}</div>` : ''}
         ${a.merge_result ? `<div class="answer ${/^Foreman merged|already merged/.test(a.merge_result) ? 'merge' : 'merge-failed'}"><span class="small muted">Merge:</span>${md(a.merge_result)}</div>` : ''}
         <div class="small muted">decided ${ago(a.decided_at)}</div>`}
  </div>`;
}

function checksLine(p) {
  if (!p.checks.length) return '<span class="muted">no CI checks</span>';
  const ok = p.checks.length - p.checksFailed.length - p.checksPending.length;
  return [ok ? `<span class="ok">✓ ${ok} passed</span>` : '', p.checksFailed.length ? `<span class="bad-t">✗ ${p.checksFailed.length} failed: ${esc(p.checksFailed.join(', '))}</span>` : '',
    p.checksPending.length ? `<span class="warn-t">… ${p.checksPending.length} running</span>` : ''].filter(Boolean).join(' · ');
}
function prHtml(p) {
  const warn = [];
  if (p.headChanged) warn.push(`The PR changed after this approval was requested (reviewed <code>${esc(p.requestedHead.slice(0, 7))}</code>, now <code>${esc(p.head.slice(0, 7))}</code>). Approving will <b>not</b> merge it; reject and ask for a new approval.`);
  if (p.state !== 'OPEN') warn.push(`The PR is already <b>${esc(p.state.toLowerCase())}</b>.`);
  if (p.mergeable === 'CONFLICTING' || p.mergeState === 'DIRTY') warn.push('The PR has merge conflicts.');
  if (p.mergeState === 'BEHIND') warn.push('The PR branch is behind its base branch.');
  if (p.draft) warn.push('The PR is a draft.');
  if (p.checksFailed.length) warn.push('Some CI checks failed.');
  return `<div class="row spread"><a href="${esc(p.url)}" target="_blank" rel="noopener"><b>#${p.number}</b> ${esc(p.title)}</a> ${pill('pr-' + p.state.toLowerCase(), p.state.toLowerCase())}</div>
    <div class="small"><span class="ok">+${p.additions}</span> <span class="bad-t">−${p.deletions}</span> in ${p.changedFiles} file${p.changedFiles === 1 ? '' : 's'} ·
      <code>${esc(p.base)}</code> ← <code>${esc(p.headBranch)}</code> @ <code>${esc(p.head.slice(0, 7))}</code> · ${checksLine(p)}
      ${p.reviewDecision ? ` · review: ${esc(p.reviewDecision.toLowerCase().replace('_', ' '))}` : ''}</div>
    ${warn.map(w => `<div class="warnbox">${w}</div>`).join('')}
    <details><summary>${p.files.length} changed file${p.files.length === 1 ? '' : 's'}</summary><div class="files">${p.files.map(f =>
      `<div><code>${esc(f.path)}</code> <span class="ok">+${f.additions}</span> <span class="bad-t">−${f.deletions}</span></div>`).join('')}</div></details>
    <details class="diff" data-diff="${p.__id}"><summary>View diff</summary><pre class="diffview">Loading…</pre></details>`;
}
function diffHtml(text) {
  return text.split('\n').map(l => {
    const cls = l.startsWith('+++') || l.startsWith('---') || l.startsWith('diff ') || l.startsWith('index ') ? 'dh'
      : l.startsWith('@@') ? 'dhunk' : l.startsWith('+') ? 'dadd' : l.startsWith('-') ? 'ddel' : '';
    return `<span class="${cls}">${esc(l)}</span>`;
  }).join('\n');
}
const prCache = {};
function wireApprovals() {
  app.querySelectorAll('.prbox[data-pr]').forEach(async (box) => {
    const id = box.dataset.pr;
    try {
      const p = await api('GET', `/approvals/${id}/pr`); p.__id = id; prCache[id] = p;
      box.innerHTML = prHtml(p);
      const d = box.querySelector('details.diff');
      d.addEventListener('toggle', async () => {
        if (!d.open || d.dataset.loaded) return;
        try { const r = await api('GET', `/approvals/${id}/diff`); d.querySelector('pre').innerHTML = diffHtml(r.diff); d.dataset.loaded = 1; }
        catch (e) { d.querySelector('pre').textContent = e.message; }
      });
    } catch (e) { box.innerHTML = `<div class="warnbox">${esc(e.message)}</div>`; }
  });
  app.querySelectorAll('form.decide').forEach(form => {
    form.querySelectorAll('button').forEach(btn => btn.onclick = async (e) => {
      e.preventDefault();
      const approve = !!btn.dataset.ok, id = form.dataset.id, type = form.dataset.type;
      const note = form.note.value.trim();
      if (!approve && !note) { toast('Write a reason first, so the agent knows what to change.', true); form.note.focus(); return; }
      if (approve && NEEDS_ANSWER.includes(type) && !note) { toast('Write your answer first: what you did or the information the agent asked for.', true); form.note.focus(); return; }
      const p = prCache[id];
      if (approve && form.dataset.merge && p) {
        const issues = [p.headChanged && 'it changed since the request (it will not be merged)', p.checksFailed.length && 'CI checks failed',
          p.checksPending.length && 'CI checks are still running', (p.mergeable === 'CONFLICTING' || p.mergeState === 'DIRTY') && 'it has conflicts'].filter(Boolean);
        if (issues.length && !confirm(`PR #${p.number}: ${issues.join('; ')}. Approve anyway?`)) return;
      }
      form.querySelectorAll('button').forEach(b => b.disabled = true);
      if (approve && form.dataset.merge) btn.textContent = 'Merging…';
      try {
        const r = await api('POST', `/approvals/${id}/${approve ? 'approve' : 'reject'}`, { note });
        if (r.merge) toast(r.merge.ok ? 'Approved and merged. The agent will verify the deploy.' : 'Approved, but the merge failed. The agent was told why.', !r.merge.ok);
        else toast(approve ? 'Approved. The agent has been woken.' : 'Rejected. The agent has been woken.');
      } catch (err) { toast(err.message, true); }
      form.note.value = ''; route();
    });
  });
}

pages.agents = async () => {
  await loadCache();
  app.innerHTML = `<div class="row spread"><h1>Agents</h1><a class="btn" href="#/agent/new">Hire agent</a></div>
    <table><tr><th>Agent</th><th>Model</th><th>Heartbeat</th><th>Open issues</th><th>Last run</th><th>7-day usage</th><th>State</th><th></th></tr>
    ${cache.agents.map(a => `<tr><td><a href="#/agent/${a.slug}"><b>${esc(a.name)}</b></a> <span class="muted">${esc(a.slug)}</span><div class="small muted">${esc(a.title)}${a.reports_to_slug ? ' · reports to ' + esc(a.reports_to_slug) : ''}</div></td>
      <td>${esc(a.model)}</td><td>${a.heartbeat_min}m${a.can_plan ? ' <span class="pill">plans</span>' : ''}</td><td><a href="#/board?assignee=${a.id}">${a.open_issues}</a></td>
      <td>${ago(a.last_run_at)}</td><td>${money(a.cost_week)}</td>
      <td>${a.running_run ? `<a href="#/run/${a.running_run}">${st('running')}</a>` : a.active ? (a.wake_requested ? pill('s-todo', 'woken') : pill('s-done', 'idle')) : pill('s-cancelled', 'inactive')}</td>
      <td>${a.active ? `<button data-wake="${a.id}">Wake</button>` : ''}</td></tr>`).join('')}</table>
    <p class="small muted">Workers run when they have assigned work (woken immediately on assignment/comments, otherwise on their heartbeat). Agents marked “plans” also get a planning check-in each heartbeat.</p>`;
  app.querySelectorAll('[data-wake]').forEach(b => b.onclick = async () => { await act(() => api('POST', `/agents/${b.dataset.wake}/wake`, {}), 'Woken — runs when a slot is free (team must be running)'); route(); });
};
pages.agents.live = true;

pages.agent = async ({ id }) => {
  await loadCache();
  const isNew = id === 'new';
  const a = isNew ? { name: '', slug: '', title: '', model: 'sonnet', heartbeat_min: 60, can_plan: 0, active: 1, instructions: '', reports_to: null } : cache.agents.find(x => x.slug === id);
  if (!a) { app.innerHTML = '<p>Agent not found.</p>'; return; }
  app.innerHTML = `<h1>${isNew ? 'Hire agent' : esc(a.name)}</h1>
    <form id="f" class="card"><div class="form">
      <div><label>Name</label><input name="name" value="${esc(a.name)}" required></div>
      ${isNew ? `<div><label>Slug (used for @mentions)</label><input name="slug" placeholder="auto from name"></div>` : `<div><label>Slug</label><input value="${esc(a.slug)}" disabled></div>`}
      <div><label>Title</label><input name="title" value="${esc(a.title)}"></div>
      <div><label>Model</label><select name="model">${opts([...new Set([...MODELS, a.model])], a.model)}</select></div>
      <div><label>Heartbeat (minutes)</label><input name="heartbeat_min" type="number" min="5" value="${a.heartbeat_min}"></div>
      <div><label>Reports to</label><select name="reports_to">${opts(cache.agents.filter(x => x.id !== a.id).map(x => [x.id, x.slug]), a.reports_to, 'nobody (board)')}</select></div>
      <div><label>Planning check-ins</label><select name="can_plan">${opts([[1, 'yes — plans on each heartbeat'], [0, 'no — only works assigned issues']], a.can_plan)}</select></div>
      <div><label>Active</label><select name="active">${opts([[1, 'active'], [0, 'inactive']], a.active)}</select></div>
      <div class="full"><label>Role instructions (added to every run's system prompt)</label><textarea name="instructions" rows="10">${esc(a.instructions)}</textarea></div>
    </div><div class="row" style="margin-top:10px"><button class="primary">${isNew ? 'Hire' : 'Save'}</button>
      ${isNew ? '' : `<a href="#/runs?agent=${a.id}">Runs</a> · <a href="#/board?assignee=${a.id}">Issues</a>`}</div></form>`;
  $('#f').onsubmit = async (e) => {
    e.preventDefault(); const d = formData(e.target);
    d.can_plan = d.can_plan === '1'; d.active = d.active === '1'; if (!d.reports_to) d.reports_to = null;
    const r = await act(() => isNew ? api('POST', '/agents', d) : api('PATCH', '/agents/' + a.id, d), 'Saved');
    await loadCache(); location.hash = '#/agent/' + r.slug;
  };
};

pages.projects = async () => {
  await loadCache();
  app.innerHTML = `<div class="row spread"><h1>Projects</h1><a class="btn" href="#/project/new">New project</a></div>
    <table><tr><th>Project</th><th>Repo</th><th>Status</th><th>Open issues</th><th>Main needs approval</th></tr>
    ${cache.projects.map(p => `<tr><td><a href="#/project/${p.slug}"><b>${esc(p.name)}</b></a><div class="small muted">${esc(p.description).slice(0, 140)}</div></td>
      <td class="mono">${p.repo_url ? esc(p.repo_url) + ` <span class="muted">(${esc(p.default_branch)})</span>` : '—'}</td><td>${st(p.status === 'active' ? 'in_progress' : 'backlog').replace(/in progress|backlog/, esc(p.status))}</td>
      <td><a href="#/board?project=${p.id}">${p.open_issues}</a></td><td>${p.require_main_approval ? 'yes' : 'no'}</td></tr>`).join('')}</table>
    <p class="small muted">Agents only work on issues in <b>active</b> projects. Paused projects keep their issues but no runs start for them.</p>`;
};

pages.project = async ({ id }) => {
  await loadCache();
  const isNew = id === 'new';
  const p = isNew ? { name: '', repo_url: '', default_branch: 'main', status: 'active', description: '', goals: '', require_main_approval: 1 } : cache.projects.find(x => x.slug === id);
  if (!p) { app.innerHTML = '<p>Project not found.</p>'; return; }
  app.innerHTML = `<h1>${isNew ? 'New project' : esc(p.name)}</h1>
    <form id="f" class="card"><div class="form">
      <div><label>Name</label><input name="name" value="${esc(p.name)}" required></div>
      <div><label>GitHub repo (owner/name or URL)</label><input name="repo_url" value="${esc(p.repo_url ?? '')}" placeholder="redmutex/MyRepo"></div>
      <div><label>Default branch</label><input name="default_branch" value="${esc(p.default_branch)}"></div>
      <div><label>Status</label><select name="status">${opts(['active', 'paused', 'archived'], p.status)}</select></div>
      <div><label>Merging to default branch</label><select name="require_main_approval">${opts([[1, 'needs board approval'], [0, 'team may merge']], p.require_main_approval)}</select></div>
      <div class="full"><label>Description (what it is, where it runs, how it deploys)</label><textarea name="description">${esc(p.description)}</textarea></div>
      <div class="full"><label>Goals (the CEO plans against these)</label><textarea name="goals">${esc(p.goals)}</textarea></div>
    </div><div class="row" style="margin-top:10px"><button class="primary">${isNew ? 'Create' : 'Save'}</button>
    ${isNew ? '' : `<a href="#/board?project=${p.id}">Issues</a>`}</div></form>`;
  $('#f').onsubmit = async (e) => {
    e.preventDefault(); const d = formData(e.target); d.require_main_approval = d.require_main_approval === '1';
    if (!d.repo_url) d.repo_url = null;
    const r = await act(() => isNew ? api('POST', '/projects', d) : api('PATCH', '/projects/' + p.id, d), 'Saved');
    await loadCache(); location.hash = '#/project/' + r.slug;
  };
};

pages.runs = async (params) => {
  const q = new URLSearchParams(params.query || '');
  const runs = await api('GET', '/runs?' + q);
  app.innerHTML = `<div class="row spread"><h1>Runs</h1><select id="f-agent" style="width:auto">${agentOpts(q.get('agent'), 'All agents')}</select></div>
    <table><tr><th>Run</th><th>Agent</th><th>Issue</th><th>Status</th><th>Started</th><th>Took</th><th>Turns</th><th>Cost</th><th>Reason / error</th></tr>
    ${runs.map(r => `<tr><td><a href="#/run/${r.id}">#${r.id}</a></td><td>${esc(r.agent)}</td><td>${r.issue ? `<a href="#/issue/${r.issue}">${r.issue}</a>` : '<span class="muted">planning</span>'}</td>
      <td>${st(r.status)}</td><td>${ago(r.started_at)}</td><td>${dur(r.started_at, r.finished_at)}</td><td>${r.num_turns || ''}</td><td>${money(r.cost_usd)}</td>
      <td class="small">${esc(r.error ? r.error.slice(0, 140) : r.reason)}</td></tr>`).join('') || '<tr><td colspan="9" class="muted">No runs yet.</td></tr>'}</table>`;
  $('#f-agent').onchange = (e) => location.hash = '#/runs' + (e.target.value ? '?agent=' + e.target.value : '');
};
pages.runs.live = true;

pages.run = async ({ id }) => {
  const r = await api('GET', '/runs/' + id);
  const evHtml = (e) => `<div class="ev ${e.kind}"><span class="t">${new Date((e.ts.includes('T') ? e.ts : e.ts.replace(' ', 'T') + 'Z')).toLocaleTimeString()}</span>${esc(e.text)}</div>`;
  app.innerHTML = `<div class="row spread"><h1>Run #${r.id} · ${esc(r.agent)}</h1><div class="row"><span id="run-status">${st(r.status)}</span>
      ${r.status === 'running' ? '<button class="bad" id="cancel">Cancel</button>' : ''}</div></div>
    <div class="row small muted" style="margin-bottom:12px">${r.issue ? `<a href="#/issue/${r.issue}">${r.issue}</a> ${esc(r.issue_title)} ·` : 'planning check-in ·'}
      ${esc(r.reason)} · model ${esc(r.model)} · started ${ago(r.started_at)} · ${dur(r.started_at, r.finished_at)} · ${money(r.cost_usd)} · ${r.num_turns || 0} turns
      ${r.cwd ? `· <span class="mono">${esc(r.cwd)}</span>` : ''}</div>
    ${r.error ? `<div class="banner">${esc(r.error)}</div>` : ''}
    <div class="row" style="margin-bottom:8px"><label class="small"><input type="checkbox" id="hide-results" style="width:auto"> hide tool output</label>
      <label class="small"><input type="checkbox" id="follow" style="width:auto" checked> follow</label></div>
    <div class="log" id="log">${r.events.map(evHtml).join('')}</div>`;
  const log = $('#log');
  const applyHide = () => log.querySelectorAll('.ev.tool_result').forEach(el => el.classList.toggle('hidden', $('#hide-results').checked));
  $('#hide-results').onchange = applyHide;
  const follow = () => { if ($('#follow')?.checked) log.scrollTop = log.scrollHeight; };
  follow();
  $('#cancel')?.addEventListener('click', async () => { await act(() => api('POST', `/runs/${r.id}/cancel`), 'Cancelling…'); });
  if (r.status === 'running') {
    const lastId = r.events.at(-1)?.id ?? 0;
    const es = new EventSource(`/api/runs/${r.id}/stream`);
    es.addEventListener('event', (m) => { const e = JSON.parse(m.data); if (e.id <= lastId) return; log.insertAdjacentHTML('beforeend', evHtml(e)); applyHide(); follow(); });
    es.addEventListener('done', () => { es.close(); setTimeout(route, 800); });
    current.cleanup = () => es.close();
  }
};

pages.approvals = async () => {
  const list = await api('GET', '/approvals');
  const pending = list.filter(a => a.status === 'pending'), done = list.filter(a => a.status !== 'pending').slice(0, 60);
  app.innerHTML = `<h1>Approvals</h1>
    ${pending.length ? pending.map(approvalCard).join('') : '<p class="muted">Nothing waiting for you.</p>'}
    ${done.length ? `<h2>Decided</h2>${done.map(approvalCard).join('')}` : ''}`;
  wireApprovals();
};
pages.approvals.live = true;

// ---------------- router + live updates ----------------
async function route() {
  if (current.cleanup) { current.cleanup(); current.cleanup = null; }
  const [path, query] = location.hash.replace(/^#/, '').split('?');
  const parts = path.split('/').filter(Boolean);
  const name = parts[0] || 'overview';
  const fn = pages[name] || pages.overview;
  document.querySelectorAll('nav a').forEach(a => a.classList.toggle('active', a.getAttribute('href').replace('#/', '') === (parts[0] || '')));
  current.page = name; current.live = !!fn.live;
  try { await fn({ id: parts[1] ? decodeURIComponent(parts[1]) : undefined, query }); } catch (e) { app.innerHTML = `<div class="banner">${esc(e.message)}</div>`; }
}

let refreshTimer;
function liveRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    const el = document.activeElement;
    const typing = el && ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName);
    const draft = [...app.querySelectorAll('textarea')].some(t => t.value.trim() && t.defaultValue !== t.value);
    const reading = !!app.querySelector('details.diff[open]');
    if (current.live && !typing && !draft && !reading && current.page !== 'run') route();
  }, 700);
}
async function refreshBadge() {
  const list = await api('GET', '/approvals?status=pending').catch(() => []);
  const b = $('#appr-badge'); b.textContent = list.length; b.classList.toggle('hidden', !list.length);
  if (navigator.setAppBadge) (list.length ? navigator.setAppBadge(list.length) : navigator.clearAppBadge()).catch(() => {}); // app icon badge when installed
}
let dropped = false;
function connect() {
  const es = new EventSource('/api/stream');
  es.onopen = () => {
    $('#conn').classList.add('hidden');
    if (dropped) { dropped = false; loadCache().catch(() => {}); refreshBadge(); liveRefresh(); } // catch up after sleep or a restart
  };
  es.addEventListener('changed', async (m) => {
    const d = JSON.parse(m.data);
    if (d.what === 'approvals') refreshBadge();
    if (['agents', 'runs'].includes(d.what)) { cache.settings = await api('GET', '/settings').catch(() => cache.settings); renderTeamState(); }
    liveRefresh();
  });
  es.addEventListener('activity', liveRefresh);
  es.onerror = () => { es.close(); dropped = true; $('#conn').classList.remove('hidden'); setTimeout(connect, 5000); };
}

// ---------------- installable app (PWA) ----------------
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(e => console.warn('service worker:', e.message));
let installPrompt = null;
const showInstall = (e) => { installPrompt = e; $('#install').classList.toggle('hidden', !e); };
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); showInstall(e); });
window.addEventListener('appinstalled', () => { showInstall(null); toast('Foreman is installed'); });
$('#install').onclick = async () => { const p = installPrompt; if (!p) return; showInstall(null); await p.prompt(); };

window.addEventListener('hashchange', route);
loadCache().then(() => { route(); refreshBadge(); connect(); });
setInterval(() => { if (current.page === 'overview' || current.page === 'agents') liveRefresh(); }, 30000);
