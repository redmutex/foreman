// "Check setup" on the Settings page: are the tools Foreman depends on installed and signed in?
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import { setting } from './db.mjs';
import { CLAUDE_BIN, ROOT } from './config.mjs';
import { gitEnv } from './workspace.mjs';

const exec = promisify(execFile);
const out = async (cmd, args) => (await exec(cmd, args, { env: gitEnv(), timeout: 20_000 })).stdout.trim();
const step = (name, fn) => fn().then(detail => ({ name, ok: true, detail }), e => ({ name, ok: false, detail: e.hint || (e.code === 'ENOENT' ? 'not installed' : String(e.stderr || e.message).trim().split('\n')[0].slice(0, 200)) }));
const fail = (hint) => { throw Object.assign(new Error(hint), { hint }); };

export function systemCheck() {
  return Promise.all([
    step('Claude Code', () => out(CLAUDE_BIN, ['--version'])),
    step('Claude login', async () => {
      const file = setting('claude_token_file');
      if (file) {
        let t = ''; try { t = fs.readFileSync(file, 'utf8').trim(); } catch (e) { fail(`can't read the token file (${e.code})`); }
        return t ? 'token file found (not tested with Claude)' : fail('the token file is empty');
      }
      const s = JSON.parse(await out(CLAUDE_BIN, ['auth', 'status']).catch(e => e.stdout || '{}'));
      return s.loggedIn ? 'signed in with the CLI' : fail('not signed in: run `claude auth login`, or set a token file');
    }),
    step('Git', () => out('git', ['--version'])),
    step('GitHub', async () => `signed in as ${await out('gh', ['api', 'user', '--jq', '.login'])}`),
    step('Disk space', async () => { const s = fs.statfsSync(ROOT), gb = s.bavail * s.bsize / 1e9; return gb < 2 ? fail(`only ${gb.toFixed(1)} GB free`) : `${gb.toFixed(0)} GB free`; }),
  ]);
}
