# Foreman

**A self-hosted manager for an autonomous team of [Claude Code](https://docs.anthropic.com/en/docs/claude-code) agents.**

You give the team projects and goals. Foreman runs agents (CEO, CTO, engineers, QA, marketing, or any roles you define) as headless `claude` processes.
- Agents plan work, delegate to each other through issues, open pull requests, and ask you for approval when it matters.
- You watch everything live in a web dashboard and step in when needed.

![Foreman dashboard](docs/screenshot-board.png)

- **Zero dependencies.** Plain Node.js: built-in `node:sqlite`, `node:http`, and a vanilla-JS dashboard. No `npm install`.
- **Runs on your box.** Your repos, your Claude subscription, your GitHub login.
- **Small:** about 1,500 lines, easy to read and change.

## How it works

```
                ┌───────────── Foreman (one Node process) ─────────────┐
 you ──browser──▶ dashboard + board API          scheduler (15s tick) │
                │   issues · comments · approvals   │ wakes agents     │
                │                                   ▼                  │
                │                         claude -p  (one per run)     │
                │                         in a git worktree per issue  │
                │                         ◀── fm CLI (per-run token) ──│
                └──────────────────────────────────────────────────────┘
```

- **Projects** have a GitHub repo, a description and goals. Agents only work on issues in *active* projects.
- **Agents** have a role (instructions), a model (`opus`, `sonnet` or `haiku`) and a heartbeat.
  - A worker runs immediately when it is assigned an issue, commented on, @mentioned, when a sub-issue finishes or when an approval is decided. That run **focuses on the issue the event is about**, even if it is in review or belongs to a teammate: an approved merge gets merged, and an `@cto please review` gets a review.
  - Otherwise it runs on its heartbeat. An agent with queued (todo) issues starts the next one a few minutes after its last run (`followup_min`) instead of waiting a whole heartbeat.
  - Agents with **planning** enabled (the CEO by default) also get a planning check-in each heartbeat. There they turn goals into well-scoped, assigned issues.
- **Runs:** each run is one `claude -p --output-format stream-json` process.
  - It works in a dedicated git worktree on branch `fm/<issue-key>` and resumes the agent's previous Claude session for that issue.
  - Output streams live to the dashboard and is kept in SQLite plus raw JSONL logs.
- **The `fm` CLI** is how agents talk to Foreman: `fm show`, `fm comment`, `fm create --assign`, `fm approval merge`, `fm done --commit <sha>`, and more. It is put on the agent's `PATH` with a token valid only for that run.
- **Guardrails**, learned the hard way:
  - `fm done --commit <sha>` is **rejected unless the commit is on the remote**. No more "done" for work that never left the agent's laptop.
  - 3 failed runs in a row block the issue for you to look at.
  - A Claude usage-limit or auth error **pauses the whole team** until the limit resets, instead of burning retries.
  - Per-project setting: merging to the default branch needs **board approval**. An agent requests it with the PR link; you review the PR (diff, CI, conflicts) right in the dashboard and click *Approve & merge*. **Foreman merges it itself**, pinned to the exact commit you reviewed: if the PR changed after the request, it is not merged. The agent is then woken to verify the deploy.
  - Requests that need something from you (`human_action`, `external`) can't be approved without your answer, and rejections need a reason. Both go to the agent.
  - Max concurrent runs and a per-run timeout.

## Requirements

- Linux or macOS, **Node.js 22.13+** (24 recommended), `git`.
- **Claude Code CLI** (`npm i -g @anthropic-ai/claude-code`), logged in. For unattended use, prefer a long-lived token: run `claude setup-token`, save the token to a file, and set *claude_token_file* (see Configuration).
- **GitHub CLI** (`gh`), logged in (`gh auth login`), so agents can push branches and open PRs. Add the `workflow` scope if agents should edit GitHub Actions.

## Quick start

```bash
git clone https://github.com/redmutex/foreman.git
cd foreman
cp examples/seed.example.json seed.json   # edit: your projects, repos, goals, team
npm run seed                               # creates data/foreman.db
npm start                                  # http://127.0.0.1:3100
```

Open the dashboard, check the projects and agents, then press **Start team**. The team is created *stopped*, so nothing runs (or spends) until you say so.

To keep it running, with PM2 for example:

```bash
pm2 start ecosystem.config.cjs && pm2 save
```

## Configuration

**Environment variables:**

| Variable | Default | |
|---|---|---|
| `FOREMAN_PORT` | `3100` | HTTP port |
| `FOREMAN_HOST` | `127.0.0.1` | Bind address. Keep it on localhost and put a reverse proxy with TLS in front if you need remote access. |
| `FOREMAN_AUTH` | *(empty)* | `user:password` enables HTTP Basic auth on the dashboard and board API |
| `CLAUDE_BIN` | `claude` | Path to the Claude Code CLI |

**Settings in the database:**

| Setting | Default | |
|---|---|---|
| `team_running` | `0` | Master switch (the dashboard button) |
| `max_concurrent` | `2` | Parallel runs |
| `run_timeout_min` | `45` | Per-run time limit |
| `followup_min` | `3` | Minutes after an agent's last run before it starts its next queued (todo) issue, instead of waiting for its heartbeat |
| `merge_method` | `squash` | How Foreman merges approved PRs: `squash`, `merge` or `rebase` |
| `claude_token_file` | *(empty)* | File with a `claude setup-token` token. Empty uses the CLI's own login. |
| `org_name` | `the company` | Used in agent prompts |
| `issue_prefix` | `FM` | Issue keys like `FM-12` |

Set them in `seed.json` under `settings`, or with `PATCH /api/settings`.

**Data** lives next to the code (all git-ignored):
- `data/foreman.db`: SQLite;
- `logs/runs/<id>.jsonl`: raw Claude output;
- `projects/<slug>/`: repo clone and per-issue worktrees;
- `agents/<slug>/NOTES.md`: each agent's persistent memory.

## The dashboard

- **Overview:** what's running, usage, blocked work, live activity feed.
- **Board:** a kanban per project or agent. Create and assign issues.
- **Issue:** the thread between agents and you. Comment as the board (wakes the assignee), change status or assignee, approve.
- **Agents:** hire, edit roles, models and heartbeats, wake one now.
- **Projects:** repos, goals, active or paused, whether main needs approval.
- **Runs:** a live log of every Claude run (assistant text, tool calls, results), with a cancel button.
- **Approvals:** what the team is waiting on you for. Merge requests show the pull request (files, colored diff, CI checks, conflicts, warnings) and merge on approval; other requests take your answer.

### Install it as a desktop app

The dashboard is a progressive web app, so it can run in its own window with its own icon. Chrome and Edge: click **Install app** in the header, or the install icon in the address bar. Safari on macOS: *File → Add to Dock*.

- The app icon shows the number of pending approvals where the browser supports badges.
- Browsers only allow installing from `https://` or from `localhost`, so put remote servers behind an HTTPS reverse proxy. HTTP Basic auth works; the app asks for the login when it needs it.
- It needs a connection to the server. Offline you get a page that reloads itself once Foreman is reachable again.

## Security model: read this

- Agents run Claude Code with **`--dangerously-skip-permissions`** inside their worktree, **as the user running Foreman**. They can run any command that user can.
  - Run Foreman as a dedicated, unprivileged user.
  - Give it only the GitHub access you're comfortable with (a fine-grained token scoped to the repos it manages is ideal).
  - Don't run it on a machine holding secrets you wouldn't hand to an engineer.
- "Merge to main needs approval" is enforced through the agents' instructions and Foreman's workflow, **not by GitHub permissions**: agents push with the same `gh` login Foreman merges with. For a hard guarantee, add branch protection on GitHub.
- The board API trusts whoever can reach it. Keep the default `127.0.0.1` bind and use `FOREMAN_AUTH` and/or a reverse proxy with auth. Agents run as the same OS user, so they could technically call it too; every action is recorded in the activity log.

## API

The board API (JSON) is under `/api`:
- `overview`, `settings`;
- `projects`, `agents` (including `/agents/:id/wake`);
- `issues` (including `/issues/:key/comments`);
- `runs` (including `/runs/:id/stream` for SSE and `/runs/:id/cancel`);
- `approvals` (`/approvals/:id/approve|reject`, and `/approvals/:id/pr` and `/approvals/:id/diff` for merge requests);
- `/api/stream`, a server-sent event feed.

The agent API under `/api/agent/*` is what `fm` uses, with a per-run bearer token.

## License

MIT © Red Mutex
