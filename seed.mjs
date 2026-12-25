// Seeds settings, projects, agents and a kick-off issue.
// Reads ./seed.json if it exists (your private setup, git-ignored), else examples/seed.example.json.
// Safe to re-run: existing projects, agents and recurring issues are left untouched; settings only apply to a new database.
// Also restores a configuration exported from the Settings page: npm run seed -- foreman-config.json
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './lib/config.mjs';
import { get, agentBySlug } from './lib/db.mjs';
import { createIssue } from './lib/ops.mjs';
import { importConfig } from './lib/portable.mjs';

const file = process.argv[2] || (fs.existsSync(path.join(ROOT, 'seed.json')) ? path.join(ROOT, 'seed.json') : path.join(ROOT, 'examples', 'seed.example.json'));
const seed = JSON.parse(fs.readFileSync(file, 'utf8'));
console.log(`seeding from ${path.relative(ROOT, file)}`);

importConfig(seed, console.log);

if (seed.kickoff && !get('SELECT 1 FROM issues LIMIT 1')) {
  const k = seed.kickoff;
  const i = createIssue({ projectId: null, title: k.title, description: k.description ?? '', priority: k.priority ?? 'high',
    assigneeId: k.assign ? agentBySlug(k.assign)?.id ?? null : null });
  console.log('issue', i.key);
}
