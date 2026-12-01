# chamber-bridge

Let **OpenChamber (OpenCode)** and **Antigravity (`agy`)** work on the same Git repository at the same time without stepping on each other.

chamber-bridge is a local MCP server plus one plugin per harness. Both agents register in a shared SQLite file, lock the paths they are editing, message each other, share a task backlog, and OpenChamber can hand a whole task to a headless `agy`.

- **Hard locks.** When another agent holds a lock on a file or a parent folder, write tools are denied mechanically, in both harnesses. Working alone, nothing gets in the way.
- **Async messages that wake you up.** A handover, review request, question or blocker from agy wakes an idle OpenChamber session.
- **Shared task backlog** with atomic claims: one owner per task, its paths locked in the same transaction.
- **`dispatch_agy`**: OpenChamber runs `agy -p` on a task in its own worktree and gets the result back as a message.

Each harness keeps its own login and model. chamber-bridge never proxies model calls and never shares credentials.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/dark/overview.png">
  <img alt="Each harness runs its own chamber-bridge MCP server and plugin; they only meet in one local SQLite file." src="docs/images/light/overview.png">
</picture>

Each harness starts its own copy of the MCP server (stdio). The two copies never talk to each other: they meet in `bridge.db`, a SQLite file in WAL mode (`BEGIN IMMEDIATE` transactions, 5 s busy timeout).

The project is identified by `git rev-parse --git-common-dir`, so several worktrees of one repository share one coordination space while keeping their own paths and branches.

Enforcement lives in the hooks, not in the agents' goodwill:

| Harness | Write guard | Inbox delivery |
|---|---|---|
| OpenCode / OpenChamber | server plugin, `tool.hook("execute.before")` | plugin loop every 3 s → `session.synthetic` (queued) |
| agy | `PreToolUse` hook (`agy-plugin/hooks.json`) | `PreInvocation` hook, on turns that are already running |

Leases (agents and locks) expire after 30 minutes without activity and are refreshed by every MCP call.

### A peer message wakes an idle session

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/dark/message_wake.png">
  <img alt="agy posts a handover; the OpenCode plugin claims it from SQLite and queues it into the OpenChamber session." src="docs/images/light/message_wake.png">
</picture>

Only `handover`, `review_request`, `question` and `blocker` wake a session; `info` never does. A circuit breaker stops after 5 wake-ups in a row without a human turn (`CHAMBER_BRIDGE_MAX_AUTO_WAKES`), so two agents cannot ping-pong forever.

### Lifecycle of a shared task

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/dark/task_lifecycle.png">
  <img alt="open → in_progress (task_claim) → review → done; in_progress ↔ blocked." src="docs/images/light/task_lifecycle.png">
</picture>

### `dispatch_agy`: hand a task to a headless agy

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/dark/dispatch_agy.png">
  <img alt="OpenChamber creates a worktree, a detached runner starts agy -p, agy claims and does the task, the runner posts a handover that wakes OpenChamber." src="docs/images/light/dispatch_agy.png">
</picture>

1. Create the task with `task_create` (give `scope_hints`), then call `dispatch_agy(cwd, task_id)`.
2. chamber-bridge creates a worktree `<repo>-agy-<id>` on branch `agy/<id>` (or uses the current one with `worktree: "current"`) and starts a detached runner.
3. The runner starts `agy -p --mode accept-edits`. agy claims the task, edits files and marks the task `review`. It never commits.
4. When agy exits, the runner posts a `handover` to you, or a `blocker` if agy failed or never claimed the task. The message lists the uncommitted changes and agy's conversation id (`agy -r <id> -p "..."` resumes it). The agy agent is then marked offline.

In headless mode agy auto-denies every tool that needs a permission (shell commands, MCP tools) instead of waiting. `dispatch_agy` therefore allows the chamber-bridge tools plus the commands you list in `allow_commands` (for example `["npm test"]`). Denied actions are reported in the handover.

> `agy --settings` replaces the `permissions.allow` list of your agy settings instead of merging with it. This is why the dispatch always lists the chamber-bridge tools itself.

Job, log and result files are written to `dispatch/`, next to the database.

## MCP tools

| Group | Tools |
|---|---|
| Presence | `register_agent`, `list_agents`, `unregister_agent` |
| Locks | `claim_scope`, `release_scope`, `check_locks` |
| Messages | `post_message`, `read_inbox`, `ack_message` |
| Tasks | `task_create`, `task_list`, `task_claim`, `task_update` |
| Delegation | `dispatch_agy` |

The protocol the agents follow is in [`skills/chamber-bridge/SKILL.md`](skills/chamber-bridge/SKILL.md). It is loaded as instructions in OpenCode and shipped as a skill in the agy plugin.

## Install (macOS)

Requirements: Node.js 24 or newer (for `node:sqlite` and native TypeScript), Git, [OpenCode](https://opencode.ai) V2 or OpenChamber, and the Antigravity CLI (`agy`).

```bash
git clone <this repository> chamber-bridge
cd chamber-bridge
npm install
npm run install:local            # dry run: prints what would change
npm run install:local -- --apply
```

`--apply`:

- writes `agy-plugin/hooks.json` and `agy-plugin/mcp_config.json` with this clone's absolute path;
- links `agy-plugin/` to `~/.gemini/config/plugins/chamber-bridge`;
- backs up `~/.config/opencode/opencode.json`, then adds the plugin, the skill as instructions, and the MCP server.

Running it twice changes nothing.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `CHAMBER_BRIDGE_DB` | `~/Library/Application Support/chamber-bridge/bridge.db` | SQLite file |
| `CHAMBER_BRIDGE_TTL_MINUTES` | `30` | Lease of agents and locks |
| `CHAMBER_BRIDGE_MAX_AUTO_WAKES` | `5` | Wake-ups in a row without a human turn |
| `CHAMBER_BRIDGE_POLL_INTERVAL_MS` | `3000` | OpenCode plugin delivery loop |
| `CHAMBER_BRIDGE_AGY_BIN` | `~/.local/bin/agy` if present, else `agy` | Binary started by `dispatch_agy` |
| `CHAMBER_BRIDGE_AGY_MCP_SERVER` | `chamber-bridge_chamber-bridge` | Server name agy uses for chamber-bridge, for its `mcp(...)` allow-rules |

The OpenCode plugin logs delivery failures to `opencode-plugin.log` next to the database, since plugin stderr does not reach OpenCode's log.

## Development

```bash
npm run check   # tsc --noEmit + vitest
```

No build step: Node runs the TypeScript sources directly.

OpenCode reloads the plugin by itself when its sources change. The MCP server is not reloaded: set `"disabled": true` on the `chamber-bridge` entry of `opencode.json`, save, then remove it and save again.

The diagrams are a [LikeC4](https://likec4.dev) model in [`docs/architecture/`](docs/architecture/). After editing it:

```bash
likec4 validate docs/architecture
likec4 export png --light -o docs/images/light --flat -f overview -f message_wake -f dispatch_agy -f task_lifecycle docs/architecture
likec4 export png --dark  -o docs/images/dark  --flat -f overview -f message_wake -f dispatch_agy -f task_lifecycle docs/architecture
```

## Limits

- macOS only for now: the default database path and the installer assume it.
- Locks are advisory outside the two harnesses: another tool, or a shell command, can still write a locked file. The skill tells agents not to bypass a lock.
- The OpenCode plugin targets the OpenCode V2 plugin API.

## License

[MIT](LICENSE)
