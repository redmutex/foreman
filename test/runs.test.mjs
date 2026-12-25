import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startForeman, sleep } from './helpers.mjs';

let f, agent;
const finished = async () => (await f.ok('GET', '/runs')).filter(r => r.status !== 'running');
const runIssue = async (title) => {
  const n = (await finished()).length;
  const i = await f.ok('POST', '/issues', { title, assignee_id: agent.id });
  await f.until(async () => (await finished()).length > n, `run for ${title}`);
  return i;
};
const again = async (key) => { const n = (await finished()).length; await f.ok('POST', `/issues/${key}/comments`, { body: 'go on' }); await f.until(async () => (await finished()).length > n, 'follow-up run'); return (await finished())[0]; };
const flag = (call, name) => { const i = call.args.indexOf(name); return i < 0 ? null : call.args[i + 1]; };

before(async () => { f = await startForeman(); agent = await f.ok('POST', '/agents', { name: 'Dev', heartbeat_min: 9999 }); await f.ok('PATCH', '/settings', { team_running: '1' }); });
after(() => f.stop());

test('a resumed session is charged only for what each run added', async () => {
  f.claude({ cost: 1.5 });
  const i = await runIssue('cost');
  await again(i.key); await again(i.key);
  assert.deepEqual((await f.ok('GET', `/issues/${i.key}`)).runs.map(r => r.cost_usd), [1.5, 1.5, 1.5]);
  assert.ok(flag(f.calls().at(-1), '--resume'));
});

test('large sessions start fresh, small ones continue', async () => {
  f.claude({ cost: 1, context: 200_000 });
  const i = await runIssue('big');
  const r = await again(i.key);
  assert.equal(flag(f.calls().at(-1), '--resume'), null);
  assert.equal(r.cost_usd, 1);
  await f.ok('PATCH', '/settings', { session_max_ktokens: 0 });
  await again(i.key);
  assert.ok(flag(f.calls().at(-1), '--resume'));
});

test('agent and team options reach Claude', async () => {
  f.claude({});
  await f.ok('PATCH', '/settings', { default_effort: 'low', fallback_model: 'haiku', max_run_usd: '2.5', extra_rules: 'Speak like a pirate.' });
  await runIssue('defaults');
  let c = f.calls().at(-1);
  assert.equal(flag(c, '--effort'), 'low'); assert.equal(flag(c, '--fallback-model'), 'haiku'); assert.equal(flag(c, '--max-budget-usd'), '2.5');
  assert.equal(flag(c, '--disallowedTools'), null);
  assert.match(flag(c, '--append-system-prompt'), /Rules from the board\nSpeak like a pirate\./);
  await f.ok('PATCH', `/agents/${agent.id}`, { effort: 'max', model: 'claude-opus-5-5', disallowed_tools: 'WebSearch, Bash(rm *)' });
  await runIssue('own');
  c = f.calls().at(-1);
  assert.equal(flag(c, '--effort'), 'max'); assert.equal(flag(c, '--model'), 'claude-opus-5-5'); assert.equal(flag(c, '--disallowedTools'), 'WebSearch, Bash(rm *)');
});

test('project instructions reach only that project', async () => {
  const p = await f.ok('POST', '/projects', { name: 'Site', instructions: 'Run make lint.' });
  const n = f.calls().length;
  await f.ok('POST', '/issues', { title: 'in project', assignee_id: agent.id, project_id: p.id });
  await f.until(() => f.calls().length > n);
  assert.match(flag(f.calls().at(-1), '--append-system-prompt'), /How to work in this project:\nRun make lint\./);
  await f.until(async () => !(await f.ok('GET', '/overview')).running.length);
  await runIssue('outside');
  assert.doesNotMatch(flag(f.calls().at(-1), '--append-system-prompt'), /make lint/);
});

test('an issue is blocked after the configured number of failures', async () => {
  await f.ok('PATCH', '/settings', { max_failures: 2 });
  f.claude({ fail: 'boom' });
  const i = await runIssue('fails');
  assert.equal((await f.ok('GET', `/issues/${i.key}`)).status, 'in_progress');
  await again(i.key);
  await f.until(async () => (await f.ok('GET', `/issues/${i.key}`)).status === 'blocked', 'blocked');
});

test('the single-run limit is reported and does not pause the team', async () => {
  f.claude({ subtype: 'error_max_budget_usd' });
  await runIssue('pricey');
  assert.match((await finished())[0].error, /\$2\.5 limit for a single run/);
  assert.equal((await f.ok('GET', '/settings')).paused_until, '');
});

test('agent and team limits stop new runs, and raising them resumes', async () => {
  f.claude({ cost: 3 });
  await f.ok('PATCH', '/settings', { max_run_usd: 0 });
  await f.ok('PATCH', `/agents/${agent.id}`, { daily_budget: 1 });
  let n = f.calls().length;
  await f.ok('POST', '/issues', { title: 'waits for agent limit', assignee_id: agent.id });
  await sleep(500); assert.equal(f.calls().length, n);
  await f.ok('PATCH', `/agents/${agent.id}`, { daily_budget: 0 });
  await f.until(() => f.calls().length > n, 'agent resumes');
  await f.until(async () => !(await f.ok('GET', '/overview')).running.length);

  for (const key of ['daily_budget', 'weekly_budget']) {
    const s = await f.ok('PATCH', '/settings', { [key]: 1 });
    assert.equal(s.gate.kind, 'budget'); assert.ok(new Date(s.gate.until) > new Date());
    n = f.calls().length;
    await f.ok('POST', '/issues', { title: `waits for ${key}`, assignee_id: agent.id });
    await sleep(500); assert.equal(f.calls().length, n);
    assert.equal((await f.ok('PATCH', '/settings', { [key]: 0 })).gate, null);
    await f.until(() => f.calls().length > n, `${key} resumes`);
    await f.until(async () => !(await f.ok('GET', '/overview')).running.length);
  }
  const said = (await f.ok('GET', '/overview')).activity.filter(a => a.action === 'stopped starting runs');
  assert.equal(said.length, 2);   // once per limit, not once per tick
});

test('an agent\'s own time limit applies', async () => {
  // 1 minute is the smallest limit, so only check that it is stored and validated.
  assert.equal((await f.ok('PATCH', `/agents/${agent.id}`, { run_timeout_min: 90 })).run_timeout_min, 90);
  assert.equal((await f.call('PATCH', `/agents/${agent.id}`, { run_timeout_min: -1 })).status, 400);
});
