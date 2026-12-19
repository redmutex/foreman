// Seeds settings, projects, agents and a kick-off issue.
// Reads ./seed.json if it exists (your private setup, git-ignored), else examples/seed.example.json.
// Safe to re-run: existing project/agent slugs are left untouched; settings are only set when missing or default.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './lib/config.mjs';
import { get, run, agentBySlug, setSetting, setting } from './lib/db.mjs';
import { createIssue } from './lib/ops.mjs';

const file = process.argv[2] || (fs.existsSync(path.join(ROOT, 'seed.json')) ? path.join(ROOT, 'seed.json') : path.join(ROOT, 'examples', 'seed.example.json'));
const seed = JSON.parse(fs.readFileSync(file, 'utf8'));
console.log(`seeding from ${path.relative(ROOT, file)}`);

const freshDb = !get('SELECT 1 FROM issues LIMIT 1') && !get('SELECT 1 FROM projects LIMIT 1');
for (const [k, v] of Object.entries(seed.settings ?? {})) {
  if (freshDb || !setting(k)) { setSetting(k, v); console.log(`setting ${k}`); }
}

for (const p of seed.projects ?? []) {
  if (get('SELECT 1 FROM projects WHERE slug = ?', p.slug)) continue;
  run(`INSERT INTO projects (slug, name, repo_url, default_branch, status, description, goals, require_main_approval) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    p.slug, p.name, p.repo_url ?? null, p.default_branch ?? 'main', p.status ?? 'active', p.description ?? '', p.goals ?? '', p.require_main_approval === 0 ? 0 : 1);
  console.log('project', p.slug);
}

for (const a of seed.agents ?? []) {
  if (agentBySlug(a.slug)) continue;
  run(`INSERT INTO agents (slug, name, title, model, instructions, heartbeat_min, can_plan, reports_to, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    a.slug, a.name, a.title ?? '', a.model ?? 'sonnet', a.instructions ?? '', a.heartbeat_min ?? 60, a.can_plan ? 1 : 0,
    a.reports_to ? agentBySlug(a.reports_to)?.id ?? null : null, a.active === 0 ? 0 : 1);
  console.log('agent', a.slug);
}

if (seed.kickoff && !get('SELECT 1 FROM issues LIMIT 1')) {
  const k = seed.kickoff;
  const i = createIssue({ projectId: null, title: k.title, description: k.description ?? '', priority: k.priority ?? 'high',
    assigneeId: k.assign ? agentBySlug(k.assign)?.id ?? null : null });
  console.log('issue', i.key);
}
