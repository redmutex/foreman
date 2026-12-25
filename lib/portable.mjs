// Export and import of the team's configuration (settings, projects, agents, recurring issues) as JSON.
// The export has the same shape as seed.json, so it doubles as a backup and a way to move to another machine.
import { all, get, run, agentBySlug, projectBySlug, setSetting, setting } from './db.mjs';
import { SCHEMA, STATE_DEFAULTS, normalizeSetting } from './settings.mjs';
import { saveSchedule } from './schedules.mjs';

const PROJECT = ['slug', 'name', 'repo_url', 'default_branch', 'status', 'description', 'goals', 'instructions', 'require_main_approval', 'merge_method'];
const AGENT = ['slug', 'name', 'title', 'model', 'effort', 'instructions', 'heartbeat_min', 'can_plan', 'active', 'daily_budget', 'run_timeout_min', 'disallowed_tools'];
const SCHEDULE = ['title', 'description', 'priority', 'freq', 'at', 'dow', 'dom', 'skip_if_open', 'active'];
const pick = (o, keys) => Object.fromEntries(keys.map(k => [k, o[k]]));

export function exportConfig() {
  return {
    settings: Object.fromEntries(SCHEMA.filter(s => !s.secret).map(s => [s.key, setting(s.key)])),   // webhook addresses are secrets
    projects: all('SELECT * FROM projects ORDER BY id').map(p => pick(p, PROJECT)),
    agents: all('SELECT a.*, b.slug AS boss FROM agents a LEFT JOIN agents b ON b.id = a.reports_to ORDER BY a.id').map(a => ({ ...pick(a, AGENT), reports_to: a.boss })),
    recurring: all('SELECT s.*, p.slug AS project, a.slug AS assignee FROM schedules s LEFT JOIN projects p ON p.id = s.project_id LEFT JOIN agents a ON a.id = s.assignee_id ORDER BY s.id')
      .map(s => ({ ...pick(s, SCHEDULE), project: s.project, assignee: s.assignee })),
  };
}

function insert(table, row) {
  const keys = Object.keys(row).filter(k => row[k] !== undefined && row[k] !== null);
  run(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, ...keys.map(k => typeof row[k] === 'boolean' ? Number(row[k]) : row[k]));
}

// Adds what's missing; existing projects, agents and recurring issues are left untouched.
// Settings are only applied to a new database.
export function importConfig(seed, log = () => {}) {
  const fresh = !get('SELECT 1 FROM issues LIMIT 1') && !get('SELECT 1 FROM projects LIMIT 1');
  for (const [k, v] of Object.entries(seed.settings ?? {})) {
    if (k in STATE_DEFAULTS) { if (fresh) setSetting(k, v); continue; }
    if (!SCHEMA.some(s => s.key === k)) { log(`ignored unknown setting ${k}`); continue; }
    if (fresh) { setSetting(k, normalizeSetting(k, v)); log(`setting ${k}`); }
  }
  for (const p of seed.projects ?? []) {
    if (get('SELECT 1 FROM projects WHERE slug = ?', p.slug)) continue;
    insert('projects', pick(p, PROJECT)); log(`project ${p.slug}`);
  }
  for (const a of seed.agents ?? []) {
    if (agentBySlug(a.slug)) continue;
    insert('agents', { model: setting('default_model'), ...pick(a, AGENT.filter(k => a[k] !== undefined)) }); log(`agent ${a.slug}`);
  }
  for (const a of seed.agents ?? []) {   // second pass: a boss may be listed after their report
    const boss = a.reports_to ? agentBySlug(a.reports_to) : null;
    if (boss) run('UPDATE agents SET reports_to = ? WHERE slug = ? AND reports_to IS NULL', boss.id, a.slug);
  }
  for (const s of seed.recurring ?? []) {
    if (get('SELECT 1 FROM schedules WHERE title = ?', s.title)) continue;
    saveSchedule(null, { ...pick(s, SCHEDULE), project_id: s.project ? projectBySlug(s.project)?.id : null, assignee_id: s.assignee ? agentBySlug(s.assignee)?.id : null });
    log(`recurring issue ${s.title}`);
  }
}
