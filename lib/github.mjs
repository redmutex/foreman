// GitHub pull-request helpers for merge approvals (uses the `gh` CLI's stored login).
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { gitEnv } from './workspace.mjs';

const exec = promisify(execFile);
const PR_RE = /https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/;
const FIELDS = 'number,title,url,state,isDraft,mergeable,mergeStateStatus,headRefOid,headRefName,baseRefName,'
  + 'additions,deletions,changedFiles,files,statusCheckRollup,reviewDecision,mergedAt,mergeCommit,isCrossRepository';

export function parsePrUrl(...texts) {
  for (const t of texts) { const m = String(t ?? '').match(PR_RE); if (m) return m[0]; }
  return null;
}

async function gh(args, timeout = 60e3) {
  const { stdout } = await exec('gh', args, { env: gitEnv(), maxBuffer: 32 * 1024 * 1024, timeout });
  return stdout;
}
const ghError = (e) => String(e.stderr || e.message || e).trim().split('\n').slice(-3).join(' ').slice(0, 500);

const cache = new Map(); // url -> { t, info }

// Normalised PR state for the dashboard and merge checks.
export async function prInfo(url, { fresh = false } = {}) {
  const hit = cache.get(url);
  if (!fresh && hit && Date.now() - hit.t < 30e3) return hit.info;
  const p = JSON.parse(await gh(['pr', 'view', url, '--json', FIELDS]));
  const checks = (p.statusCheckRollup ?? []).map(c => ({
    name: c.name || c.context || 'check',
    result: String(c.conclusion || c.state || c.status || '').toUpperCase(),   // SUCCESS, FAILURE, PENDING, IN_PROGRESS, SKIPPED...
  }));
  const bad = checks.filter(c => ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(c.result));
  const waiting = checks.filter(c => ['PENDING', 'IN_PROGRESS', 'QUEUED', 'EXPECTED', 'WAITING', ''].includes(c.result));
  const info = {
    number: p.number, title: p.title, url: p.url, state: p.state, draft: p.isDraft,
    mergeable: p.mergeable, mergeState: p.mergeStateStatus, head: p.headRefOid, headBranch: p.headRefName, base: p.baseRefName,
    additions: p.additions, deletions: p.deletions, changedFiles: p.changedFiles,
    files: (p.files ?? []).slice(0, 100).map(f => ({ path: f.path, additions: f.additions, deletions: f.deletions })),
    checks, checksFailed: bad.map(c => c.name), checksPending: waiting.map(c => c.name),
    reviewDecision: p.reviewDecision || null, mergedAt: p.mergedAt || null, mergeCommit: p.mergeCommit?.oid || null, fork: !!p.isCrossRepository,
  };
  cache.set(url, { t: Date.now(), info });
  return info;
}

export async function prDiff(url, max = 300_000) {
  const d = await gh(['pr', 'diff', url, '--color', 'never']);
  return d.length > max ? d.slice(0, max) + `\n[... diff truncated, ${d.length - max} more characters — see the PR on GitHub]` : d;
}

const merging = new Set();

// Merge an approved PR, but only at the exact commit the board reviewed.
// Returns { ok, merged, sha?, text } — text is a markdown line for the issue thread.
export async function mergeApprovedPr(url, expectedHead, method = 'squash', { deleteBranch = false } = {}) {
  if (merging.has(url)) return { ok: false, text: `Foreman is already merging ${url}.` };
  merging.add(url);
  try {
    let p;
    try { p = await prInfo(url, { fresh: true }); } catch (e) { return { ok: false, text: `Foreman could not read ${url}: ${ghError(e)}` }; }
    if (p.state === 'MERGED') return { ok: true, merged: true, sha: p.mergeCommit, text: `PR ${url} was already merged (\`${(p.mergeCommit || '').slice(0, 7)}\`).` };
    if (p.state === 'CLOSED') return { ok: false, text: `PR ${url} is closed, so Foreman did not merge it.` };
    if (expectedHead && p.head !== expectedHead) {
      return { ok: false, text: `**Not merged:** PR ${url} changed after the approval was requested (reviewed \`${expectedHead.slice(0, 7)}\`, now \`${p.head.slice(0, 7)}\`). Request a new merge approval for the current version.` };
    }
    if (p.draft) return { ok: false, text: `**Not merged:** PR ${url} is still a draft. Mark it ready and request a new approval.` };
    const flag = { squash: '--squash', merge: '--merge', rebase: '--rebase' }[method] || '--squash';
    try {
      await gh(['pr', 'merge', url, flag, '--match-head-commit', p.head], 120e3);
    } catch (e) {
      return { ok: false, text: `**Foreman could not merge** ${url}: ${ghError(e)}\nFix it (rebase, conflicts, failing checks), push, and request a new merge approval.` };
    }
    let sha = null;
    for (let i = 0; i < 5 && !sha; i++) {
      try { const after = await prInfo(url, { fresh: true }); if (after.state === 'MERGED') sha = after.mergeCommit; } catch {}
      if (!sha) await new Promise(r => setTimeout(r, 2000));
    }
    // Through the API rather than `gh pr merge --delete-branch`, which also touches the local repository it runs in.
    let deleted = false;
    if (deleteBranch && sha && !p.fork && p.headBranch !== p.base) {
      const [, owner, repo] = url.match(PR_RE);
      deleted = await gh(['api', '-X', 'DELETE', `repos/${owner}/${repo}/git/refs/heads/${p.headBranch.split('/').map(encodeURIComponent).join('/')}`]).then(() => true, () => false);
    }
    return { ok: true, merged: true, sha, text: `Foreman merged ${url} (${method}${sha ? `, merge commit \`${sha.slice(0, 7)}\`` : ''}), pinned to the reviewed commit \`${p.head.slice(0, 7)}\`.${deleted ? ` Branch \`${p.headBranch}\` was deleted on GitHub.` : ''}` };
  } finally {
    merging.delete(url);
    cache.delete(url);
  }
}
