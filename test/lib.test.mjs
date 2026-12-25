import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { tempCopy } from './helpers.mjs';

const c = tempCopy(); after(c.cleanup);
const lib = (m) => import(path.join(c.dir, 'lib', m));
const { setSetting, run, get } = await lib('db.mjs');
const { fromLocal, localParts } = await lib('time.mjs');
const { inWorkingHours } = await lib('gate.mjs');
const { nextRun } = await lib('schedules.mjs');
const { pruneLogs } = await lib('housekeeping.mjs');
const set = (o) => Object.entries(o).forEach(([k, v]) => setSetting(k, v));

test('local times, including daylight saving changes', () => {
  assert.equal(fromLocal(2026, 7, 1, 9, 0, 'Europe/Berlin').toISOString(), '2026-07-01T07:00:00.000Z');
  assert.equal(fromLocal(2026, 1, 32, 9, 0, 'Europe/Berlin').toISOString(), '2026-02-01T08:00:00.000Z');
  assert.equal(fromLocal(2026, 3, 29, 2, 30, 'Europe/Berlin').getUTCDate(), 29);        // a time that doesn't exist
  assert.equal(fromLocal(2026, 1, 1, 0, 0, 'Asia/Karachi').toISOString(), '2025-12-31T19:00:00.000Z');
  assert.deepEqual(localParts(new Date('2025-12-31T19:00:00Z'), 'Asia/Karachi'), { y: 2026, mo: 1, d: 1, h: 0, mi: 0, s: 0, dow: 4 });
});

test('working hours', () => {
  const at = (s) => inWorkingHours(new Date(s));
  set({ timezone: 'Asia/Karachi', work_start: '09:00', work_end: '18:00', work_days: '1,2,3,4,5' });   // UTC+5
  assert.equal(at('2026-01-05T04:00:00Z'), true);    // Monday 09:00
  assert.equal(at('2026-01-05T03:59:00Z'), false);
  assert.equal(at('2026-01-05T13:00:00Z'), false);   // 18:00
  assert.equal(at('2026-01-04T06:00:00Z'), false);   // Sunday
  set({ timezone: 'UTC', work_start: '22:00', work_end: '06:00' });
  assert.equal(at('2026-01-09T23:00:00Z'), true);    // Friday night
  assert.equal(at('2026-01-10T05:00:00Z'), true);    // still Friday's shift
  assert.equal(at('2026-01-10T23:00:00Z'), false);   // Saturday night
  assert.equal(at('2026-01-05T05:00:00Z'), false);   // Sunday's shift
  set({ work_start: '', work_end: '', work_days: '1,2,3,4,5,6,0' });
  assert.equal(at('2026-01-04T03:00:00Z'), true);
});

test('next recurring time', () => {
  set({ timezone: 'Europe/Berlin' });
  const next = (s, after) => nextRun({ at: '09:00', dow: 1, dom: 1, ...s }, new Date(after)).toISOString();
  assert.equal(next({ freq: 'daily' }, '2026-01-05T07:59:00Z'), '2026-01-05T08:00:00.000Z');
  assert.equal(next({ freq: 'daily' }, '2026-01-05T08:00:00Z'), '2026-01-06T08:00:00.000Z');
  assert.equal(next({ freq: 'weekdays' }, '2026-01-09T08:00:00Z'), '2026-01-12T08:00:00.000Z');
  assert.equal(next({ freq: 'weekly', dow: 0 }, '2026-01-05T08:00:00Z'), '2026-01-11T08:00:00.000Z');
  assert.equal(next({ freq: 'monthly', dom: 28 }, '2026-02-28T09:00:00Z'), '2026-03-28T08:00:00.000Z');
  assert.equal(next({ freq: 'daily' }, '2026-03-28T08:00:00Z'), '2026-03-29T07:00:00.000Z');   // still 09:00 after the clocks change
});

test('old run logs are deleted only when a period is set', () => {
  run("INSERT INTO agents (slug, name) VALUES ('a', 'A')");
  const logs = path.join(c.dir, 'logs', 'runs'); fs.mkdirSync(logs, { recursive: true });
  for (const [id, days] of [[1, 40], [2, 5]]) {
    run(`INSERT INTO runs (id, agent_id, status, cost_usd, finished_at) VALUES (?, 1, 'succeeded', 2, datetime('now', '-${days} days'))`, id);
    run("INSERT INTO run_events (run_id, kind, text) VALUES (?, 'result', 'x')", id); fs.writeFileSync(path.join(logs, `${id}.jsonl`), '{}');
  }
  run("INSERT INTO runs (id, agent_id, status) VALUES (3, 1, 'running')"); fs.writeFileSync(path.join(logs, '3.jsonl'), '{}');
  assert.equal(pruneLogs(), 0); assert.equal(fs.readdirSync(logs).length, 3);
  set({ keep_logs_days: '30' });
  assert.equal(pruneLogs(), 1); assert.deepEqual(fs.readdirSync(logs).sort(), ['2.jsonl', '3.jsonl']);
  assert.equal(get('SELECT COUNT(*) n FROM run_events').n, 1); assert.equal(get('SELECT cost_usd c FROM runs WHERE id = 1').c, 2);
});

test('costs stored as session totals by older versions are corrected once', () => {
  const o = tempCopy();
  try {
    fs.mkdirSync(path.join(o.dir, 'data'));
    const file = path.join(o.dir, 'data', 'foreman.db'), db = new DatabaseSync(file);
    db.exec("CREATE TABLE runs (id INTEGER PRIMARY KEY, agent_id INTEGER, issue_id INTEGER, status TEXT, session_id TEXT, started_at TEXT, finished_at TEXT, cost_usd REAL DEFAULT 0)");
    for (const [s, x] of [['a', 1], ['a', 3], ['b', 2], ['a', 0], ['a', 3.5], ['a', 1]]) db.prepare('INSERT INTO runs (session_id, cost_usd) VALUES (?, ?)').run(s, x);
    db.close();
    const open = () => execFileSync(process.execPath, ['--input-type=module', '-e', "import('./lib/db.mjs').then(m => console.log(JSON.stringify(m.all('SELECT cost_usd c FROM runs ORDER BY id').map(r => r.c))))"], { cwd: o.dir, encoding: 'utf8', stdio: 'pipe' }).trim();
    assert.equal(open(), '[1,2,2,0,0.5,1]'); assert.equal(open(), '[1,2,2,0,0.5,1]');
  } finally { o.cleanup(); }
});
