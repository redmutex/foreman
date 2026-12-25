// Runs Foreman from a temporary copy, with stand-ins for `claude` and `gh`, so tests cost nothing and touch nothing.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const FAKE_CLAUDE = `#!${process.execPath}
const fs = require('fs'), path = require('path'), dir = process.env.FAKE_DIR, args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); return i < 0 ? null : args[i + 1]; };
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f))); } catch { return d; } };
const cfg = read('claude.json', {}), totals = read('totals.json', {});
const sid = opt('--resume') || 's' + Math.random().toString(36).slice(2);
totals[sid] = (totals[sid] || 0) + (cfg.cost ?? 1);                       // like Claude: a resumed session reports its running total
fs.writeFileSync(path.join(dir, 'totals.json'), JSON.stringify(totals));
fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ args, agent: process.env.FOREMAN_AGENT, issue: process.env.FOREMAN_ISSUE, prompt: fs.readFileSync(0, 'utf8') }) + '\\n');
const say = (o) => console.log(JSON.stringify({ session_id: sid, ...o }));
say({ type: 'system', subtype: 'init', model: 'fake', cwd: process.cwd() });
say({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: cfg.context ?? 1000, output_tokens: 0 } } });
setTimeout(() => {
  say({ type: 'result', subtype: cfg.subtype || (cfg.fail ? 'error' : 'success'), is_error: !!(cfg.fail || cfg.subtype), result: cfg.subtype ? undefined : cfg.fail || 'ok', num_turns: 1, total_cost_usd: totals[sid], usage: {} });
  process.exit(cfg.fail || cfg.subtype ? 1 : 0);
}, cfg.ms ?? 0);
`;
const FAKE_GH = `#!${process.execPath}
const fs = require('fs'), path = require('path'), dir = process.env.FAKE_DIR, args = process.argv.slice(2), f = path.join(dir, 'pr.json');
fs.appendFileSync(path.join(dir, 'gh.jsonl'), JSON.stringify(args) + '\\n');
const pr = JSON.parse(fs.readFileSync(f));
if (args[1] === 'view') console.log(JSON.stringify(pr));
if (args[1] === 'merge') fs.writeFileSync(f, JSON.stringify({ ...pr, state: 'MERGED', mergeCommit: { oid: 'c'.repeat(40) } }));
`;

const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
export const sleep = (ms) => new Promise(r => setTimeout(r, ms));

export function tempCopy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foreman-test-'));
  for (const f of ['lib', 'bin', 'public', 'examples', 'server.mjs', 'seed.mjs', 'package.json']) fs.cpSync(path.join(SRC, f), path.join(dir, f), { recursive: true });
  const fake = path.join(dir, 'fake'); fs.mkdirSync(fake);
  fs.writeFileSync(path.join(fake, 'package.json'), '{"type":"commonjs"}');
  fs.writeFileSync(path.join(fake, 'claude'), FAKE_CLAUDE, { mode: 0o755 });
  fs.writeFileSync(path.join(fake, 'gh'), FAKE_GH, { mode: 0o755 });
  return { dir, fake, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

export async function startForeman({ tick = 100 } = {}) {
  const c = tempCopy(), port = await freePort();
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.mjs'], { cwd: c.dir, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, FOREMAN_PORT: String(port), FOREMAN_HOST: '127.0.0.1', FOREMAN_AUTH: '', FOREMAN_TICK_MS: String(tick), CLAUDE_BIN: path.join(c.fake, 'claude'), FAKE_DIR: c.fake, PATH: `${c.fake}:${process.env.PATH}` } });
  let log = ''; child.stdout.on('data', d => log += d); child.stderr.on('data', d => log += d);
  for (let i = 0; !log.includes('listening'); i++) { if (i > 200) throw new Error('server did not start: ' + log); await sleep(25); }
  const call = async (method, p, body) => {
    const res = await fetch(`http://127.0.0.1:${port}/api${p}`, { method, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const ok = async (...a) => { const r = await call(...a); if (r.status !== 200) throw new Error(`${a[0]} ${a[1]}: ${r.status} ${JSON.stringify(r.body)}`); return r.body; };
  const lines = (f) => { try { return fs.readFileSync(path.join(c.fake, f), 'utf8').trim().split('\n').map(l => JSON.parse(l)); } catch { return []; } };
  return {
    ...c, port, call, ok, log: () => log,
    claude: (cfg) => fs.writeFileSync(path.join(c.fake, 'claude.json'), JSON.stringify(cfg)),
    pr: (p) => fs.writeFileSync(path.join(c.fake, 'pr.json'), JSON.stringify(p)),
    calls: () => lines('calls.jsonl'), gh: () => lines('gh.jsonl'),
    until: async (fn, what = 'condition', ms = 4000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${log}`); await sleep(40); } },
    stop: async () => { const gone = new Promise(r => child.once('exit', r)); child.kill('SIGKILL'); await gone; c.cleanup(); },
  };
}
