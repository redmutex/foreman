// Deletes old run logs when the board has set a retention period. Runs themselves (cost, summary, outcome) stay.
import fs from 'node:fs';
import path from 'node:path';
import { all, run, setting } from './db.mjs';
import { LOGS_DIR } from './config.mjs';
import { logActivity } from './ops.mjs';
import { toSql } from './time.mjs';

export function pruneLogs() {
  const days = Number(setting('keep_logs_days'));
  if (!days) return 0;
  const old = new Set(all('SELECT id FROM runs WHERE finished_at < ?', toSql(new Date(Date.now() - days * 86400e3))).map(r => r.id));
  if (!old.size) return 0;
  let n = 0;
  for (const { run_id: id } of all('SELECT DISTINCT run_id FROM run_events')) if (old.has(id)) run('DELETE FROM run_events WHERE run_id = ?', id);
  for (const f of fs.readdirSync(LOGS_DIR)) {
    const id = Number(/^(\d+)\.jsonl$/.exec(f)?.[1]);
    if (old.has(id)) { fs.unlinkSync(path.join(LOGS_DIR, f)); n++; }
  }
  if (n) logActivity('foreman', 'deleted old run logs', `${n} older than ${days} days`);
  return n;
}
