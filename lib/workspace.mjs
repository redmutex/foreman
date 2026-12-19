// Git workspaces: one base clone per project, one worktree per issue (branch fm/<key>).
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { PROJECTS_DIR, AGENTS_DIR } from './config.mjs';

const exec = promisify(execFile);

export function gitEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete env.GH_TOKEN; delete env.GITHUB_TOKEN;   // use gh's stored login via the credential helper
  return env;
}

async function git(cwd, ...args) {
  const { stdout } = await exec('git', args, { cwd, env: gitEnv(), maxBuffer: 32 * 1024 * 1024, timeout: 10 * 60 * 1000 });
  return stdout.trim();
}

export function repoCloneUrl(repo) {
  if (!repo) return null;
  if (/^(https?:|git@|ssh:|\/)/.test(repo)) return repo;
  return `https://github.com/${repo.replace(/\.git$/, '')}.git`;   // "owner/name" shorthand
}

export function baseRepoDir(project) { return path.join(PROJECTS_DIR, project.slug, 'repo'); }

export async function ensureBaseRepo(project) {
  const dir = baseRepoDir(project);
  if (!fs.existsSync(path.join(dir, '.git'))) {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    await git(path.dirname(dir), 'clone', '--quiet', repoCloneUrl(project.repo_url), dir);
  } else {
    await git(dir, 'fetch', '--quiet', '--prune', 'origin');
  }
  return dir;
}

export async function ensureIssueWorkspace(project, issue) {
  if (!project) {
    const dir = path.join(PROJECTS_DIR, '_unsorted', issue.key);
    fs.mkdirSync(dir, { recursive: true });
    return { cwd: dir, branch: null };
  }
  if (!project.repo_url) {
    const dir = path.join(PROJECTS_DIR, project.slug, 'files');
    fs.mkdirSync(dir, { recursive: true });
    return { cwd: dir, branch: null };
  }
  const base = await ensureBaseRepo(project);
  const branch = issue.branch || `fm/${issue.key.toLowerCase()}`;
  const wt = path.join(PROJECTS_DIR, project.slug, 'wt', issue.key);
  if (!fs.existsSync(path.join(wt, '.git'))) {
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    await git(base, 'worktree', 'prune');
    const local = await git(base, 'branch', '--list', branch);
    const remote = await git(base, 'branch', '-r', '--list', `origin/${branch}`);
    if (local) await git(base, 'worktree', 'add', '--quiet', wt, branch);
    else if (remote) await git(base, 'worktree', 'add', '--quiet', '-b', branch, wt, `origin/${branch}`);
    else await git(base, 'worktree', 'add', '--quiet', '-b', branch, wt, `origin/${project.default_branch || 'main'}`);
  }
  return { cwd: wt, branch };
}

export async function removeIssueWorkspace(project, issue) {
  if (!project?.repo_url) return;
  const wt = path.join(PROJECTS_DIR, project.slug, 'wt', issue.key);
  if (!fs.existsSync(wt)) return;
  const dirty = await git(wt, 'status', '--porcelain').catch(() => 'x');
  if (dirty) return;   // never throw away uncommitted work
  await git(baseRepoDir(project), 'worktree', 'remove', wt).catch(() => {});
}

// Is this commit on the remote (any branch)? Used to reject "done" for work that was never pushed.
export async function commitOnRemote(project, sha) {
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) return { ok: false, why: 'not a commit SHA' };
  const base = await ensureBaseRepo(project);
  try {
    const branches = await git(base, 'branch', '-r', '--contains', sha);
    if (branches) return { ok: true, branches: branches.split('\n').map(s => s.trim()) };
    return { ok: false, why: `commit ${sha} exists locally but is not on any branch of origin — push it first` };
  } catch {
    return { ok: false, why: `commit ${sha} is not on origin (${project.repo_url}) — push it first` };
  }
}

export function agentHome(agent) {
  const dir = path.join(AGENTS_DIR, agent.slug);
  fs.mkdirSync(dir, { recursive: true });
  const notes = path.join(dir, 'NOTES.md');
  if (!fs.existsSync(notes)) fs.writeFileSync(notes, `# ${agent.name} — working notes\n\nPersistent memory across runs. Keep it short and current.\n`);
  return dir;
}
