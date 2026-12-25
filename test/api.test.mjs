import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { startForeman, tempCopy, sleep } from './helpers.mjs';

let f;
before(async () => { f = await startForeman(); });
after(() => f.stop());

test('settings are validated together and can be reset', async () => {
  const bad = await f.call('PATCH', '/settings', { org_name: 'Acme', max_concurrent: 'lots' });
  assert.equal(bad.status, 400); assert.match(bad.body.error, /Parallel runs/);
  assert.equal((await f.ok('GET', '/settings')).org_name, 'the company');   // nothing half-saved
  assert.equal((await f.call('PATCH', '/settings', { nonsense: 1 })).status, 400);
  assert.equal((await f.ok('PATCH', '/settings', { max_concurrent: 5 })).max_concurrent, '5');
  assert.equal((await f.ok('PATCH', '/settings', { max_concurrent: null })).max_concurrent, '2');
  const { groups, settings } = await f.ok('GET', '/settings/schema');
  assert.ok(settings.every(s => groups.some(g => g.id === s.group) && s.label));
});

test('new agents use the default model; bad values are refused', async () => {
  await f.ok('PATCH', '/settings', { default_model: 'haiku' });
  assert.equal((await f.ok('POST', '/agents', { name: 'Ann' })).model, 'haiku');
  assert.equal((await f.call('POST', '/agents', { name: 'Ann' })).status, 409);
  assert.equal((await f.call('POST', '/agents', { name: 'Bo', effort: 'heroic' })).status, 400);
  assert.equal((await f.call('POST', '/projects', { name: 'P', merge_method: 'yolo' })).status, 400);
});

test('recurring issues', async () => {
  const ann = (await f.ok('GET', '/agents'))[0];
  assert.equal((await f.call('POST', '/schedules', { title: 'x', freq: 'hourly' })).status, 400);
  const s = await f.ok('POST', '/schedules', { title: 'Weekly review', freq: 'weekly', dow: 1, at: '09:00', assignee_id: ann.id });
  const i = await f.ok('POST', `/schedules/${s.id}/run`);
  assert.equal(i.status, 'todo');
  assert.equal((await f.call('POST', `/schedules/${s.id}/run`)).status, 409);     // previous one still open
  // Due while stopped: nothing. Once running: exactly one issue, and the next time moves on.
  await f.ok('PATCH', `/issues/${i.key}`, { status: 'done' });
  const db = new DatabaseSync(path.join(f.dir, 'data', 'foreman.db')); db.exec('PRAGMA busy_timeout = 5000');
  db.exec("UPDATE schedules SET next_run_at = '2020-01-01 00:00:00'"); db.close();
  const count = async () => (await f.ok('GET', '/issues?q=Weekly')).length;
  await sleep(300); assert.equal(await count(), 1);
  await f.ok('PATCH', '/settings', { team_running: '1' });
  await f.until(async () => await count() === 2, 'due issue'); await sleep(300);
  assert.equal(await count(), 2);
  const [now] = (await f.ok('GET', '/schedules')).list;
  assert.ok(new Date(now.next_run_at + 'Z') > new Date()); assert.ok(now.last_issue);
  await f.ok('PATCH', '/settings', { team_running: '0' });
  await f.ok('DELETE', `/schedules/${s.id}`); assert.equal((await f.ok('GET', '/schedules')).list.length, 0);
});

test('webhook notifications in every format', async () => {
  const got = []; let status = 200;
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', d => b += d); req.on('end', () => { got.push({ headers: req.headers, body: b }); res.statusCode = status; res.end(); }); });
  await new Promise(r => hook.listen(0, '127.0.0.1', r));
  assert.equal((await f.call('POST', '/notify/test')).status, 400);
  await f.ok('PATCH', '/settings', { notify_url: `http://127.0.0.1:${hook.address().port}/topic`, public_url: 'https://fm.example/' });
  await f.ok('POST', '/notify/test');
  assert.equal(got[0].body, 'Notifications from Foreman work.'); assert.equal(got[0].headers.click, 'https://fm.example/#/settings');
  assert.equal(Buffer.from(got[0].headers.title.slice(10, -2), 'base64').toString(), 'Foreman test notification');
  for (const [format, key] of [['slack', 'text'], ['discord', 'content'], ['json', 'title']]) {
    await f.ok('PATCH', '/settings', { notify_format: format }); await f.ok('POST', '/notify/test');
    assert.match(JSON.parse(got.at(-1).body)[key], /Foreman test notification/);
  }
  status = 500; const r = await f.call('POST', '/notify/test'); assert.equal(r.status, 502); assert.match(r.body.error, /500/); assert.doesNotMatch(r.body.error, /topic/);
  hook.close(); hook.closeAllConnections();
  await f.ok('PATCH', '/settings', { notify_url: '' });
});

test('merging: project method, branch cleanup, required checks', async () => {
  const url = 'https://github.com/acme/site/pull/7', head = 'a'.repeat(40);
  const base = { number: 7, title: 'T', url, state: 'OPEN', isDraft: false, headRefOid: head, headRefName: 'fm/x-1', baseRefName: 'main' };
  const p = await f.ok('POST', '/projects', { name: 'Site', merge_method: 'rebase' });
  const i = await f.ok('POST', '/issues', { title: 'ship', project_id: p.id });
  const db = new DatabaseSync(path.join(f.dir, 'data', 'foreman.db')); db.exec('PRAGMA busy_timeout = 5000');
  const ask = () => Number(db.prepare("INSERT INTO approvals (issue_id, type, summary, pr_url, pr_head) VALUES (?, 'merge', 's', ?, ?)").run(i.id, url, head).lastInsertRowid);
  await f.ok('PATCH', '/settings', { merge_requires_checks: '1', delete_merged_branch: '1' });
  const id = ask();
  f.pr({ ...base, statusCheckRollup: [{ name: 'tests', conclusion: 'FAILURE' }] });
  const no = await f.call('POST', `/approvals/${id}/approve`, {}); assert.equal(no.status, 409); assert.match(no.body.error, /tests/);
  f.pr({ ...base, statusCheckRollup: [{ name: 'tests', status: 'IN_PROGRESS' }] });
  assert.equal((await f.call('POST', `/approvals/${id}/approve`, {})).status, 409);
  assert.equal((await f.ok('GET', '/approvals?status=pending')).length, 1);          // still waiting for the board
  f.pr({ ...base, statusCheckRollup: [{ name: 'tests', conclusion: 'SUCCESS' }] });
  const yes = await f.ok('POST', `/approvals/${id}/approve`, {});
  assert.ok(yes.merge.ok); assert.match(yes.merge.text, /was deleted on GitHub/);
  assert.ok(f.gh().some(a => a[1] === 'merge' && a.includes('--rebase') && a.includes(head)));
  assert.ok(f.gh().some(a => a.join(' ') === 'api -X DELETE repos/acme/site/git/refs/heads/fm/x-1'));
  // Never from a fork, and not when switched off.
  const deletes = () => f.gh().filter(a => a[0] === 'api').length, n = deletes();
  f.pr({ ...base, isCrossRepository: true }); await f.ok('POST', `/approvals/${ask()}/approve`, {});
  await f.ok('PATCH', '/settings', { delete_merged_branch: '0' });
  f.pr(base); await f.ok('POST', `/approvals/${ask()}/approve`, {});
  assert.equal(deletes(), n); db.close();
});

test('an exported configuration restores on a new installation', async () => {
  await f.ok('PATCH', '/settings', { org_name: 'Acme', notify_url: 'https://hooks.example/secret' });
  await f.ok('POST', '/agents', { name: 'Boss', reports_to: null, daily_budget: 4 });
  await f.ok('PATCH', '/agents/1', { reports_to: 'boss' });
  await f.ok('POST', '/schedules', { title: 'Monthly report', freq: 'monthly', dom: 3, at: '08:30', assignee_id: 'boss' });
  const conf = await f.ok('GET', '/export');
  assert.doesNotMatch(JSON.stringify(conf), /secret/);
  const c = tempCopy();
  try {
    fs.writeFileSync(path.join(c.dir, 'foreman-config.json'), JSON.stringify(conf));
    const seed = () => execFileSync(process.execPath, ['seed.mjs', 'foreman-config.json'], { cwd: c.dir, encoding: 'utf8', stdio: 'pipe' });
    seed();
    const again = execFileSync(process.execPath, ['--input-type=module', '-e', "import('./lib/portable.mjs').then(m => console.log(JSON.stringify(m.exportConfig())))"], { cwd: c.dir, encoding: 'utf8', stdio: 'pipe' });
    assert.deepEqual(JSON.parse(again), conf);
    assert.doesNotMatch(seed(), /project|agent|recurring/);   // re-running adds nothing
  } finally { c.cleanup(); }
});

test('the example seed still works', () => {
  const c = tempCopy();
  try { assert.match(execFileSync(process.execPath, ['seed.mjs'], { cwd: c.dir, encoding: 'utf8', stdio: 'pipe' }), /agent ceo[\s\S]*issue FM-1/); } finally { c.cleanup(); }
});
