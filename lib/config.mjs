import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PORT = Number(process.env.FOREMAN_PORT || 3100);
export const HOST = process.env.FOREMAN_HOST || '127.0.0.1';
export const API_URL = `http://127.0.0.1:${PORT}`;
export const PROJECTS_DIR = path.join(ROOT, 'projects');   // repo clones + per-issue worktrees
export const AGENTS_DIR = path.join(ROOT, 'agents');       // per-agent home (NOTES.md memory)
export const LOGS_DIR = path.join(ROOT, 'logs', 'runs');   // raw stream-json per run
export const BIN_DIR = path.join(ROOT, 'bin');             // `fm` CLI for agents
export const CLAUDE_BIN = process.env.CLAUDE_BIN || 'claude';          // Claude Code CLI on PATH
export const AUTH = process.env.FOREMAN_AUTH || '';                 // optional "user:password" for the dashboard/board API
