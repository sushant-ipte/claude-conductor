# claude-conductor

A local orchestrator for headless [Claude Code](https://docs.anthropic.com/en/docs/claude-code).
You queue tasks or schedule them with cron. Conductor runs them with `claude -p` against the
projects you've granted, and it backs off when your machine is busy.

It comes with a small web UI and an HTTP API, and it keeps everything in one SQLite file.

## Why

Running Claude Code unattended on your own machine raises three problems:

1. **It competes with you for the machine.** A long agent run, or an Android emulator it
   started, can make your laptop unusable. Conductor checks CPU, RAM, swap and load. It only
   starts work when the machine is idle. Under load it freezes running tasks (`SIGSTOP`). If
   the load lasts, it saves the Claude session, frees the RAM and resumes the same session
   later.
2. **It needs guard rails.** Conductor won't touch a project until you grant it. Every run
   gets an allow/deny tool policy. Git commit and push are separate per-project switches.
   When a task hits a permission wall it is marked *blocked* instead of improvising. You
   then add guidance or approve a specific tool rule, and it resumes the same session.
3. **Scheduled work gets lost.** If your laptop was asleep at 02:00, the nightly job never
   ran. Conductor can backfill missed runs, limit a schedule to a date window, and retry
   failed runs.

## Features

- **Task queue**: priorities, pause/resume/cancel, re-queue. Interrupted tasks run before
  new ones. Only one task runs per repo at a time.
- **Claude Code runner**: streams `stream-json` events into the task log, captures the
  session id and resumes with `--resume`. It sorts each outcome into *done*, *blocked*,
  *transient* (retried with backoff), *limit* or *failed*. A task counts as done when it
  ends with a `## Summary of work done` section. A `NEEDS_OPERATOR:` line in that summary
  raises an alert.
- **Cron scheduler**: 5-field cron expressions, `@hourly`/`@daily`/`@weekly`/`@monthly`,
  `every:<seconds>`, optional start/until window, backfill of missed runs (capped),
  auto-retry on failure.
- **Resource governor**: four states, *idle*, *busy*, *heavy* and *danger*:
  - *busy* (above `cpu_throttle`/`mem_throttle`/`swap_throttle`/`load_throttle`): no new tasks start.
  - *heavy* (above `cpu_suspend`/`mem_suspend`/`swap_suspend`): running tasks are suspended.
  - heavy for more than `checkpoint_after_sec`: the session is checkpointed and the task re-queued.
  - *danger* sustained for `self_kill_sustained_sec`: running work is checkpointed and the
    process exits, so run it under a supervisor that restarts it.
- **Orphan emulator reaper**: finds headless Android emulators (`qemu-system-*` with
  `-no-window`) that a task left behind. It freezes them along with their task, pins them to
  N cores, leaves their CPU out of the "machine is busy" check, and stops them once no task
  is running. Windowed emulators are never touched. Turn it off with `emulator_reaper: 0`.
- **Task scopes**:
  - *guarded*: a project task, limited to that project's directory.
  - *broad*: a group task that runs in a parent directory and may edit every repo below it.
    The group itself must be granted.
  - *global*: no project. Runs in the global workspace directory.
- **Groups**: a group is a parent directory. A project belongs to it if it lives under that
  directory. Run a prompt as *fanout* (one task per member) or *broad* (one task at the
  parent).
- **Per-project git switches**: `git_commit` and `git_push` override any git rules in the
  tool lists, and the agent is told what it may do.
- **Cron cleanup rule**: scheduled runs must stop any server, watcher or container they started.
- **Crash recovery**: after a crash or reboot, tasks that were running go back to the queue
  and resume their saved session.
- **Retention**: finished tasks and dismissed alerts are deleted after `retention_days`.

## Quick start

Requirements: Node.js 20+, and the `claude` CLI installed and logged in. Linux gets every
feature. On macOS everything works except the swap check, the emulator reaper and
process-tree signalling, which read `/proc`.

```bash
git clone <this repo> claude-conductor && cd claude-conductor
npm install
npm run build        # builds the web UI into dist/
npm start            # http://127.0.0.1:7878
```

Then:

1. **Projects**: add a project path (or set `projectRoots` and click *Rescan*), then
   **Grant** it.
2. **Tasks → New task**: pick the project, write a prompt and queue it.
3. **Blocked**: give guidance or approve a tool rule when a task stops for permission.
4. **Schedules**: add a recurring job.

Run `npm run check` for lint, typecheck, tests and build.

### Run it as a service (systemd user unit)

```ini
# ~/.config/systemd/user/claude-conductor.service
[Unit]
Description=claude-conductor

[Service]
ExecStart=/usr/bin/env node /path/to/claude-conductor/src/index.js
Restart=always
RestartSec=30
Nice=10

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload && systemctl --user enable --now claude-conductor
```

`Restart=always` matters: a *danger* self-kill relies on the supervisor to bring it back.

## Configuration

Settings are resolved in this order: **environment variables**, then **the config file**,
then **built-in defaults**. Runtime settings are copied into the database on first start
and can be changed later from the UI (Settings) or `POST /api/settings`.

| Env var | Default | Meaning |
|---|---|---|
| `CONDUCTOR_HOME` | `~/.claude-conductor` | Data dir (SQLite db, logs) |
| `CONDUCTOR_CONFIG` | `$CONDUCTOR_HOME/config.json` | JSON config file (optional) |
| `CONDUCTOR_HOST` | `127.0.0.1` | Bind address |
| `CONDUCTOR_PORT` | `7878` | HTTP port |
| `CONDUCTOR_ROOTS` | *(none)* | `:`-separated directories scanned for projects |
| `CONDUCTOR_WORKSPACE` | `$CONDUCTOR_HOME/workspace` | Working directory for global tasks |
| `CLAUDE_BIN` | `claude` | Claude Code executable |
| `CONDUCTOR_QUIET` | – | `1` = log to file only |

See [`examples/config.example.json`](examples/config.example.json) for the config file. The
most useful runtime settings:

| Setting | Default | |
|---|---|---|
| `cpu_throttle` / `mem_throttle` / `swap_throttle` / `load_throttle` | 75 / 85 / 25 / 0.9 | Above these: start nothing new |
| `cpu_suspend` / `mem_suspend` / `swap_suspend` | 88 / 92 / 50 | Above these: suspend running tasks |
| `cpu_resume` | 60 | Resume suspended tasks below this CPU % |
| `checkpoint_after_sec` | 30 | Sustained heavy load → checkpoint and free RAM |
| `self_kill_sustained_sec` | 120 | Sustained danger → checkpoint and exit |
| `parallel_min_queue` / `parallel_min_free_mem` | 5 / 45 | Extra parallel tasks only with a long queue and free RAM |
| `emulator_reaper` / `emulator_max_cores` / `emulator_idle_grace_sec` | 1 / 4 / 600 | Orphan emulator handling |
| `default_allowed_tools` / `default_disallowed_tools` | guarded lists | Claude Code permission rules |
| `standing_rules` | `[]` | Extra rules added to every prompt |
| `claude_model` | `""` | Passed as `--model` when set |
| `task_disabled_plugins` | `[]` | Claude Code plugins switched off for conductor runs |
| `max_retries` / `retry_backoff_sec` | 3 / 30 | Transient-error retries (exponential backoff) |
| `cron_backfill_max` | 14 | Most catch-up runs per interval schedule |
| `retention_days` | 14 | Finished-task retention |
| `inhibit_sleep` | 0 | Linux: hold a `systemd-inhibit` sleep lock while a task runs |

## HTTP API

All responses are `{ "ok": true, "data": … }` or `{ "ok": false, "error": "…" }`.
**There is no authentication.** The server binds to `127.0.0.1` by default. Don't expose it
to a network.

| Method | Path | Description |
|---|---|---|
| GET | `/api/health` | Liveness |
| GET | `/api/status` | Governor verdict, running tasks, counts, active alerts |
| GET | `/api/stream` | Server-Sent Events (tasks, task_event, resource, alert, crons, projects, groups) |
| POST | `/api/pause` | `{ paused }`: pause/resume the whole queue |
| GET / POST | `/api/settings` | Read / update runtime settings (`claude_bin` is file-only) |
| GET | `/api/projects` | List projects |
| POST | `/api/projects` | `{ path, name? }`: add a project (starts locked) |
| POST | `/api/projects/rescan` | Discover projects under the configured roots |
| POST | `/api/projects/:id/grant` | `{ granted }` |
| POST | `/api/projects/:id` | Update `git_commit`, `git_push`, `allowed_tools`, `disallowed_tools`, `name`, `notes` |
| GET | `/api/projects/:id/policy` | Effective allow/deny tool policy |
| DELETE | `/api/projects/:id` | Forget a project |
| POST | `/api/projects/run-across` | `{ prompt, scope: granted\|all }`: one task per project |
| GET / POST | `/api/groups` | List / create `{ name, path, mode: fanout\|broad }` |
| POST | `/api/groups/:id` | Update `name`, `path`, `mode`, `granted` |
| POST | `/api/groups/:id/run` | `{ prompt, scope }` |
| DELETE | `/api/groups/:id` | Delete a group |
| GET | `/api/tasks?status=&limit=` | List tasks |
| POST | `/api/tasks` | `{ prompt, title?, priority?, projectId? \| groupId? }` |
| GET | `/api/tasks/:id` | Task + event log |
| POST | `/api/tasks/:id/pause` · `resume` · `cancel` · `requeue` | Lifecycle |
| POST | `/api/tasks/:id/teach` | `{ teaching?, approveTools? }`: continue a blocked task |
| POST | `/api/tasks/:id/edit` | `{ title?, prompt?, priority? }` |
| DELETE | `/api/tasks/:id` | Delete (not while running) |
| GET | `/api/crons` | List schedules with their last 5 runs |
| POST | `/api/crons` | Create (see the example below) |
| POST | `/api/crons/:id` | Update any field |
| POST | `/api/crons/:id/run` | Run now (ignores the window) |
| DELETE | `/api/crons/:id` | Delete |
| GET | `/api/alerts?all=1` | Alerts |
| POST | `/api/alerts/:id/clear` · `/api/alerts/clear` | Dismiss |

### Example: a nightly schedule

[`examples/nightly-tests.cron.json`](examples/nightly-tests.cron.json):

```bash
curl -s -X POST http://127.0.0.1:7878/api/crons \
  -H 'Content-Type: application/json' \
  -d @examples/nightly-tests.cron.json
```

Schedules only add work to the queue. The engine runs it when the machine is idle.

## How a task runs

1. The engine picks the next eligible task: resumed sessions first, then by priority, then
   oldest first. The project must be granted, or the task explicitly forced.
2. It builds the prompt: scope rules, git rules, the cron cleanup rule (scheduled runs
   only), your `standing_rules`, a resume note, operator guidance, the task itself, and the
   required summary section.
3. It runs `claude -p … --output-format stream-json --allowedTools … --disallowedTools …
   [--resume <session>]` in the task's directory, in its own process group.
4. The exit code and result subtype decide the outcome. The output text is only examined
   after a real failure, so a successful run that happens to mention "timeout" is never
   misread.

## Development

```bash
npm run dev        # server with --watch
npm run dev:web    # Vite dev server on :5178, proxying /api to :7878
npm test           # node:test, no network, never launches a real claude
```

The project layout:

- `src/runner/`: the engine, the Claude runner, outcome checks, process-tree signalling, the emulator reaper
- `src/resource/`: the governor
- `src/scheduler/`: cron
- `src/projects/`: the project registry, tool policy, groups
- `src/web/`: the HTTP API
- `web/`: the React UI

## License

[MIT](LICENSE) © Sushant Ipte
