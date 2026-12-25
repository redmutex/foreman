// SQLite storage (node:sqlite, no native deps).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.mjs';
import { DEFAULTS } from './settings.mjs';

fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
export const db = new DatabaseSync(path.join(ROOT, 'data', 'foreman.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

db.exec(`
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  repo_url TEXT, default_branch TEXT DEFAULT 'main',
  status TEXT NOT NULL DEFAULT 'active',            -- active | paused | archived
  description TEXT DEFAULT '', goals TEXT DEFAULT '',
  require_main_approval INTEGER NOT NULL DEFAULT 1,
  created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS agents (
  id INTEGER PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL, title TEXT DEFAULT '',
  model TEXT NOT NULL DEFAULT 'sonnet', instructions TEXT DEFAULT '',
  heartbeat_min INTEGER NOT NULL DEFAULT 60,
  can_plan INTEGER NOT NULL DEFAULT 0,               -- wakes on heartbeat even with no assigned issue
  reports_to INTEGER REFERENCES agents(id),
  active INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT, wake_requested INTEGER NOT NULL DEFAULT 0, wake_reason TEXT,
  created_at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS issues (
  id INTEGER PRIMARY KEY, key TEXT UNIQUE, project_id INTEGER REFERENCES projects(id),
  parent_id INTEGER REFERENCES issues(id), title TEXT NOT NULL, description TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'todo',  -- backlog todo in_progress in_review blocked done cancelled
  priority TEXT NOT NULL DEFAULT 'medium',  -- critical high medium low
  assignee_id INTEGER REFERENCES agents(id),
  created_by_type TEXT DEFAULT 'board', created_by_id INTEGER,
  branch TEXT, commit_sha TEXT, fail_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')), done_at TEXT);
CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY, issue_id INTEGER NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  author_type TEXT NOT NULL, author_id INTEGER, body TEXT NOT NULL, run_id INTEGER,
  created_at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY, agent_id INTEGER NOT NULL REFERENCES agents(id), issue_id INTEGER REFERENCES issues(id),
  status TEXT NOT NULL DEFAULT 'running',  -- running succeeded failed cancelled timeout
  reason TEXT, session_id TEXT, token TEXT, model TEXT, cwd TEXT, pid INTEGER,
  started_at TEXT DEFAULT (datetime('now')), finished_at TEXT, exit_code INTEGER,
  cost_usd REAL DEFAULT 0, input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0,
  num_turns INTEGER DEFAULT 0, summary TEXT, error TEXT);
CREATE TABLE IF NOT EXISTS run_events (
  id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  ts TEXT DEFAULT (datetime('now')), kind TEXT, text TEXT);
CREATE INDEX IF NOT EXISTS run_events_run ON run_events(run_id, id);
CREATE TABLE IF NOT EXISTS sessions (
  agent_id INTEGER NOT NULL, issue_id INTEGER NOT NULL, session_id TEXT NOT NULL,
  updated_at TEXT DEFAULT (datetime('now')), PRIMARY KEY (agent_id, issue_id));
CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY, issue_id INTEGER REFERENCES issues(id), agent_id INTEGER REFERENCES agents(id),
  run_id INTEGER, type TEXT NOT NULL, summary TEXT NOT NULL, details TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending', decision_note TEXT,
  created_at TEXT DEFAULT (datetime('now')), decided_at TEXT);
CREATE TABLE IF NOT EXISTS wakes (
  id INTEGER PRIMARY KEY, agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  issue_id INTEGER REFERENCES issues(id) ON DELETE CASCADE, reason TEXT, created_at TEXT DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS wakes_agent ON wakes(agent_id);
CREATE TABLE IF NOT EXISTS schedules (          -- recurring issues
  id INTEGER PRIMARY KEY, title TEXT NOT NULL, description TEXT DEFAULT '', project_id INTEGER REFERENCES projects(id),
  assignee_id INTEGER REFERENCES agents(id), priority TEXT NOT NULL DEFAULT 'medium',
  freq TEXT NOT NULL,                              -- daily | weekdays | weekly | monthly
  at TEXT NOT NULL DEFAULT '09:00', dow INTEGER NOT NULL DEFAULT 1, dom INTEGER NOT NULL DEFAULT 1,
  skip_if_open INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 1,
  next_run_at TEXT, last_issue_id INTEGER REFERENCES issues(id) ON DELETE SET NULL, created_at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY, ts TEXT DEFAULT (datetime('now')), actor TEXT, action TEXT, detail TEXT,
  issue_id INTEGER, run_id INTEGER);
`);

// Additive migrations for databases created by older versions. Returns true when the column was just added.
function addColumn(table, def) { try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${def}`); return true; } catch { return false; } }
addColumn('approvals', 'pr_url TEXT');        // merge approvals: the PR to merge
addColumn('approvals', 'pr_head TEXT');       // the PR head commit when approval was requested (what the board reviews)
addColumn('approvals', 'merge_result TEXT');  // what happened when Foreman tried to merge it
addColumn('agents', "effort TEXT DEFAULT ''");                        // '' = the team default
addColumn('agents', 'daily_budget REAL NOT NULL DEFAULT 0');          // 0 = no limit
addColumn('agents', 'run_timeout_min INTEGER NOT NULL DEFAULT 0');    // 0 = the team default
addColumn('agents', "disallowed_tools TEXT DEFAULT ''");              // passed to claude --disallowedTools
addColumn('projects', "instructions TEXT DEFAULT ''");                // rules for everyone working in this project
addColumn('projects', "merge_method TEXT DEFAULT ''");                // '' = the team default
addColumn('runs', 'context_tokens INTEGER DEFAULT 0');                // size of the session at the end of the run
// Claude reports a resumed session's cost as a running total. cost_usd is this run's share; session_cost_usd is that total.
if (addColumn('runs', 'session_cost_usd REAL DEFAULT 0')) {
  // Older versions stored the running total as the run's own cost: split it up, once.
  db.exec('BEGIN');
  const totals = new Map();
  for (const r of db.prepare('SELECT id, session_id, cost_usd FROM runs WHERE cost_usd > 0 ORDER BY id').all()) {
    db.prepare('UPDATE runs SET session_cost_usd = ?, cost_usd = ? WHERE id = ?').run(r.cost_usd, runCost(r.cost_usd, totals.get(r.session_id)), r.id);
    totals.set(r.session_id, r.cost_usd);
  }
  db.exec('COMMIT');
}

// A run's own cost, from the session total Claude reports and the total before the run.
export function runCost(total, before = 0) { return total >= before ? total - before : total; }

for (const [k, v] of Object.entries(DEFAULTS)) {
  db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').run(k, v);
}

export const all = (sql, ...p) => db.prepare(sql).all(...p);
export const get = (sql, ...p) => db.prepare(sql).get(...p);
export const run = (sql, ...p) => db.prepare(sql).run(...p);

export function setting(key) { return get('SELECT value FROM settings WHERE key = ?', key)?.value ?? ''; }
export function setSetting(key, value) {
  run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, String(value));
}
export function settings() { return Object.fromEntries(all('SELECT key, value FROM settings').map(r => [r.key, r.value])); }

export function nextIssueKey() {
  const prefix = setting('issue_prefix') || 'FM';
  const n = (get('SELECT MAX(id) AS m FROM issues')?.m ?? 0) + 1;
  return `${prefix}-${n}`;
}

export function issueByKey(key) { return get('SELECT * FROM issues WHERE key = ?', String(key).toUpperCase()); }
export function agentBySlug(slug) { return get('SELECT * FROM agents WHERE slug = ? OR lower(name) = lower(?)', slug, slug); }
export function projectBySlug(slug) { return get('SELECT * FROM projects WHERE slug = ? OR lower(name) = lower(?)', slug, slug); }
