# Subagents

phi ships a built-in `subagents` extension (`packages/coding-agent/src/extensions/subagents/`,
wired like the hub extension with one line in `src/extensions/index.ts`). It makes subagents a
first-class, high-visibility feature: you always know whether subagents are running, what each
one is doing, on which model, and what it has consumed. To redirect a running child or hear
from it, see [Agent messaging](agent-messaging.md).

Upstream pi only offers subagents as a copy-paste example extension
(`examples/extensions/subagent/`), and our swarm skills (`/use-luna`, `/kimi-agents`) fell back
to headless `pi -p ... &` background processes — invisible from the parent session. This
extension replaces both: the skills' "use the session's subagent tool if present" branch now
always has one.

## Background by default: the main thread stays yours

In interactive sessions (TUI and RPC) the `subagent` tool **does not block the parent
agent**. It validates and spawns the children, returns a launch receipt immediately, and the
main thread is free: you can keep talking to the parent model, run other tools, even launch
more subagent groups while the first is running. Results are delivered as `subagent-results`
messages (each triggers a follow-up turn automatically), and the parent model picks the work
back up from there:

- **Parallel groups (`tasks`) deliver per run.** A run that finishes (done, failed, or killed)
  while siblings are still running is delivered immediately, marked
  `<name>: k of n finished; still running: …`. The closing message, sent when the last run
  settles, carries only the results not delivered yet plus a one-line group summary naming the
  earlier ones — a full result is never delivered twice. One straggler can no longer withhold
  the rest of the group.
- Single and chain launches deliver once, when they settle (a chain's steps feed each other).

- Pass `background: false` on the tool call to get the old blocking behavior. Escape (a run
  abort) kills a blocking group, but **Send now does not**: it interrupts only the parent's
  current step, and a blocking call it lands on moves to the background instead of dying. The
  call returns at once with a receipt (`details.background` and `details.detached` set) telling
  the model the runs keep going, and their results arrive as `subagent-results` messages like a
  background launch's (per run for a parallel group; a chain's current step and the steps after
  it keep running). Children spawned before the move still see their parent as blocked, so
  their `message_parent` questions return "proceed with your best judgment".
- Non-interactive modes (`--mode json`, `-p`/print) always block — the process would exit
  before the children finished otherwise. Nested subagents therefore block, which is what a
  fan-out step wants anyway.
- Aborting the parent's turn (escape) does **not** kill background subagents; kill them from
  the `/subagents` viewer (`x`). Session shutdown kills everything.
- Because the tool result is written before the children finish, background child usage is
  reported in the results-message header (`↑ ↓ tokens · cost`) rather than on the tool
  result's `usage` field. Blocking mode still reports `usage` as before.
- **Compaction never touches the children.** They are independent processes; the parent
  compacting (auto or `/compact`) does not pause, kill, or summarize them. Results that
  arrive while a compaction is running are queued and delivered when it finishes — never
  dropped. If a compaction completes while background runs are still in flight, the
  extension injects a `subagent-compaction-note` message naming them, so the model keeps
  expecting the results message in its fresh context instead of re-launching the work.

## What you see

While any subagent is running, a **live board** is pinned above the editor. The boards there
always stack in one fixed order, top to bottom: `/loop`, overseer threads, **waiting on**,
**subagents** (then any extension widget, then `/btw`), never by which one updated last:

```
◉ subagents 2 running · 1 done · ↑12k ↓48k · $0.42
  ⠹ ws-a      luna:max · 1m42s · 3t · ⚒12 · ↑4.2k ↓12k · $0.14 · ctx 8%  $ npm test
  ⠹ ws-b      luna:max · 1m38s · 2t · ⚒9 · ↑3.1k ↓9.8k · $0.11 · ctx 6%  edit src/foo.ts
  ✓ reviewer  opus-4-5 · 0m51s · 4t · ⚒3 · ↑0.8k ↓1.5k · $0.06 · ctx 4%
```

Per agent: status glyph (spinner / ✓ / ✗ / ⊘), name, model + thinking level, elapsed time,
turns, tool calls, tokens up/down, cost, context usage as % of the model's window, and the
current tool call (`$ npm test`, `edit src/foo.ts`, …). The footer shows a
`⚒ 2 subagents 1m42s · $0.42` chip at the same time. When the last agent settles, the final
board lingers for a few seconds and then clears — no subagents, no board, no doubt.

When the child JSON stream reports recovery, the board and persisted result add a compact
privacy-safe diagnostic such as `retry ×1 recovered`, `fallback a/model → b/model`, or
`served b/model`. The requested model remains unchanged. Only bounded model identifiers,
retry counts, and fallback state are retained; provider error bodies and other request
content are not copied into this metadata.

The live board appears **once** — in the widget/footer area. While agents run, the
transcript row is a single compact status line (background mode: a launch receipt); the
board is not duplicated into the transcript. With an empty editor, press `↓` to select the
first live agent, use `↑`/`↓` to move between rows, and press `enter` to inspect that
agent's thread directly; `esc` cancels the selection. This mirrors Claude Code's fast
keyboard drill-in without requiring `/subagents` first. The board clamps every rendered
line to the current terminal width, including after a resize. Once settled, the transcript row (or the
`subagent-results` message in background mode) shows the final board collapsed and, expanded
(`ctrl+o`), each agent's full step timeline, final output rendered as markdown, and per-agent
usage. Everything is persisted, so a resumed session renders the same board.

## `/subagents`: inspect a running agent's thread

`/subagents` opens an interactive viewer over the live board (or the last settled swarm).
It remains the explicit entry point and works after a swarm settles; direct `↓`/`enter`
navigation is available while the live board is running:

- `↑`/`↓` selects an agent row, `enter` drills into that agent's thread: task, full step
  timeline, output so far, current activity — following live while the agent runs
  (`↑`/`↓`/`pageUp`/`pageDown` scroll, scrolling up stops follow-end).
- `x` kills the selected agent (its process gets SIGTERM, the run is marked aborted; the
  rest of the group keeps going).
- `p` pins a durable board snapshot into the transcript (the old `/subagents` behavior;
  still what the command does in non-TUI modes).
- `esc` goes back / closes, `q` closes from anywhere.

## The `subagent` tool

Three modes, exactly one per call:

| Mode | Shape | Behavior |
|---|---|---|
| single | `{ task, name?, agent?, model?, cwd?, fast?, timeoutSeconds? }` | One child, result is its final answer |
| parallel | `{ tasks: [...], concurrency? }` | Up to 24 tasks, default concurrency 6 (max 12) |
| chain | `{ chain: [...] }` | Sequential; `{previous}` in a task is replaced with the prior step's output |

Two management verbs ride on the same tool, so the parent model never has to hunt PIDs with
`ps`/`kill`: `{"action":"status"}` returns a plain-text live board (status, stall flags, idle
time, usage, kill provenance), and `{"action":"kill","target":"<name|handle|runId>"}`
terminates one run through the same session-scoped kill handles the `/subagents` viewer uses.

### Fast mode

`fast: true` starts a child in fast mode (`--service-tier fast`, the [`/fast` tier](service-tiers.md):
Anthropic fast mode on Claude Opus, the OpenAI / Codex fast tier). It goes on a single task, on
each `tasks[]` / `chain[]` item, or at the top level as the default for items without their own.
A model without a fast tier is refused before anything spawns. While a child runs,
`{"action":"fast","target":"<name|handle|runId|all>","fast":true|false}` sends
`{"type":"set_fast_mode","enabled":...}` on its stdin control channel; the child calls
`setFastMode` and the change applies from its next model request, including the next step of a
turn in flight (a chain step that has not started takes the new value at spawn). Fast runs show
`↯ fast` on the board and in `status` (`(served standard)` when the provider downgraded the last
response). The phi iPhone app sees it too (`fast: true` on the subagent thread's summary) and can
turn it on or off for a running child (`session.setServiceTier`, sent as the same
`set_fast_mode`); see [remote-protocol.md](https://github.com/Exowatt-Labs/phi/blob/main/packages/coding-agent/docs/remote-protocol.md#requests-on-a-subagent-session).
Anthropic bills fast output at a premium; the Codex fast tier is free on a ChatGPT
subscription.

Each task resolves its model in this order:

1. `model`: a direct reference, `provider/modelId[:thinkingLevel]` — e.g. `exowatt/luna:max`.
   Validated against the parent's catalog before anything spawns.
2. `agent`: a named agent definition (`~/.pi/agent/agents/*.md`, or `.pi/agents/*.md` with
   `agentScope: "both"` and a confirmation prompt) supplying system prompt, tools, and model.
3. The pinned default, `subagents.models.default` / `PHI_SUBAGENT_MODEL_DEFAULT`, when one is
   set (see [Pinning subagent models](#pinning-subagent-models)).
4. Otherwise the child **inherits the parent session's current model and thinking level**.

A task's `model` wins over its agent definition's `model`.

Children run as fresh `phi --mode json -p --no-session` processes (isolated context, no session
files), and the parent consumes their event streams live. Feads identity delegation is
opportunistic and fail-open: it never delays process launch. When `/no-feads` is active for
the parent session, the built-in runtime guard skips delegation, flares, and heartbeats
entirely, so spawning a child makes zero built-in Feads requests. See
[Feads coordination and `/no-feads`](../feads.md).

## Pinning subagent models

An orchestrating session (or you) can pin which models the `subagent` tool may launch, and
which model a task gets when it names none. A session started with a Luna-only policy cannot
launch Opus or Fable subagents.

```json
{
  "subagents": {
    "models": {
      "default": "exowatt/luna:max",
      "allow": ["exowatt/luna:max", "anthropic/claude-sonnet-5:medium"]
    }
  }
}
```

The setting lives in `settings.json` and merges like the other `subagents` settings (project
over global). Two environment variables override it for one process tree, key by key:

| Env | Overrides | Format |
|---|---|---|
| `PHI_SUBAGENT_MODEL_DEFAULT` | `subagents.models.default` | One model reference |
| `PHI_SUBAGENT_MODEL_ALLOW` | `subagents.models.allow` | Comma-separated patterns |

The env wins when it is set. An empty env string counts as unset for that key, so the setting
applies; an empty env cannot clear a configured allowlist. `PHI_SUBAGENT_MODEL_ALLOW='*'` allows
every model.

**Effective model per task:** `task.model` ?? the agent definition's `model` ?? the pinned
default ?? the parent session's model and thinking level. The default applies only to tasks
whose input and agent definition both name no model. It flows into the child's `--model`
argument, so the board and status show the model that actually runs.

**Allowlist.** With a non-empty `allow`, every task's effective model must match at least one
pattern, including a model inherited from the parent. Otherwise the whole call is refused
before anything spawns (single, parallel and chain alike; no partial launch). The error lists
each offending task with its model and where that model came from, the allowed patterns, and
the default:

```
Subagent call refused by the subagent model policy; nothing was launched.
Not allowed: reviewer → anthropic/claude-opus-5-5:high (task model).
Allowed: exowatt/luna:max, anthropic/claude-sonnet-5:medium. Default: exowatt/luna:max.
Set "model" on those tasks to an allowed model; tasks that name no model (directly or through their agent) get the default exowatt/luna:max.
```

(The message is one line; it is wrapped here.) With an allowlist and no default, a task that
names no model inherits the parent's model, and the refusal says to set `model` or configure
a default.

**Pattern grammar:**

| Pattern | Matches |
|---|---|
| `provider/id` | That model at any thinking level, or none |
| `provider/id:level` | That model at exactly that level |
| `provider/id:l1\|l2` | That model at either level |
| `exowatt/*` | Every model of a provider |
| `anthropic/claude-opus-*:high\|xhigh` | `*` globs inside the provider or the id |
| `luna:max` | No `/`: that id under any provider (here at level `max`) |

Task models are canonicalized with the same resolver the runner uses, so a bare id resolves to
its provider through the model registry before matching. Provider and id compare
case-insensitively, the level exactly. A trailing `:…` is a level list only when every part
is a thinking level (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`); otherwise it
is part of the id.

**What the model sees.** Only when a policy is set, the `subagent` tool description gains one
line, for example `Subagent models are pinned: allowed exowatt/luna:max,
anthropic/claude-sonnet-5:medium; default exowatt/luna:max. Tasks with any other model are
refused.` That way the model picks allowed models up front. The line is computed when the
session's tool loadout is built. The check itself reads settings and env fresh on every
launch.

**Nesting.** Subagent children never get the `subagent` tool (`PI_SUBAGENT_ID` turns the
extension off), so the policy is enforced in the session that calls `subagent`. The runner still
exports the resolved policy as `PHI_SUBAGENT_MODEL_DEFAULT` / `PHI_SUBAGENT_MODEL_ALLOW` to its
children. The env pin is what binds a session other than the caller: an
[overseer thread](overseer.md) gets it from its `subagentModels`, and any phi process started
with these variables set follows them, whatever its cwd's project settings say.

## Liveness watchdog and budgets

A child can wedge without an error: a dead provider stream or a hung tool process. The v2
watchdog uses **parsed child events** as liveness, not raw stdout/stderr bytes. It grants spawn
grace before expecting the first event, and treats a `tool_execution_start` without a
`toolCallId` as `inTool` (the lenient, tool-side path).

Two layers apply:

1. **Observable stream idle timeout.** `packages/ai` aborts a provider stream after
   `streamIdleTimeoutMs` of raw transport inactivity (default `420000`; `0` disables) and lets
   normal retry policy restart it. Provider ping bytes count as activity even when parsing
   intentionally discards them. The guard arms only where phi can install a raw response-byte
   or WebSocket-frame hook; SDK-only Google GenAI/Vertex, native Bedrock, and custom APIs
   without such a hook remain unguarded rather than treating decoded items as keepalives.
2. **Subagent watchdog (the runner).** A soft stall is a TUI/footer notice (plus one parent
   wake-up for background runs, see below). A stream-side hard kill is allowed at
   `max(15 minutes, 3 × streamIdleTimeoutMs)`; when the stream idle guard is disabled, this
   path is soft-only. Tool-side thresholds remain tool-aware so a quiet build is not judged
   like a quiet model stream.

Event traffic is not progress. Every bash output chunk is a `tool_execution_update` event, so
a command that prints forever looks alive to the idle-based checks above: a `createdb` with no
TTY and no password re-printed `Password: ` for 17 hours (156 MB of log) inside a subagent that
the watchdog never touched. Two wall clocks now bound that case regardless of traffic:

- **Per-tool-call ceiling** (`subagents.toolMaxMinutes`, default **90**): when one tool
  execution has been outstanding that long, the child is killed with a `tool-runaway` verdict
  naming the tool call and its duration. It is floored at `toolStallHardMinutes`;
  `message_parent` waits are exempt (they have their own timeout).
- **Absolute run ceiling** (`subagents.maxHardRunMinutes`, default **360**): a run without an
  explicit `timeoutSeconds` is killed at this age even while producing. It is floored at
  `maxRunMinutes`. An explicit `timeoutSeconds` replaces it (`0` = deliberately uncapped).

**Waking the parent (bounded).** For a background run, a soft stall, the first over-budget
flag, and any kill (stall, budget, tool runaway, absolute ceiling) each send one short
`subagent-stall-note` into the parent session as a follow-up that triggers a turn, so an idle
parent is woken instead of nobody noticing. Each condition fires at most once per run; the note
is ephemeral (dropped from context after the parent's next reply) and names the run, the
condition, elapsed time, last activity, and the `status` / `message` / `kill` actions.
Recovered flags and repeat stalls stay TUI-only, and a blocking parent (still inside the tool
call) is never woken. The runner sends `SIGTERM`, waits 20 seconds for the child to flush, then
sends `SIGKILL`; the failure report includes the killed turn's partial output and is delivered
as a result message.

The default **120-minute run budget** kills only an idle child. A producing child that runs over
budget is flagged and checked again every 15 minutes, up to the absolute ceiling. An explicit
per-task `timeoutSeconds` is still a hard cap; `0` disables that cap. `subagents.watchdogEnabled:
false` disables every watchdog kill, including budget kills and both ceilings (an explicit
`timeoutSeconds` still applies).

`settings.json` knobs (all optional, minutes):

```jsonc
{
  "streamIdleTimeoutMs": 420000,
  "subagents": {
    "watchdogEnabled": true,
    "stallSoftMinutes": 5,      // silent while awaiting model output → TUI/footer flag
    "stallHardMinutes": 15,     // stream hard floor; see 3× stream-idle rule above
    "toolStallSoftMinutes": 20, // silent while a tool execution is outstanding
    "toolStallHardMinutes": 60,
    "toolMaxMinutes": 90,       // one tool call, wall clock, even while printing; 0 disables
    "maxRunMinutes": 120,       // default soft budget; 0 disables
    "maxHardRunMinutes": 360    // absolute cap without timeoutSeconds; 0 disables
  }
}
```

## Child isolation: memory and CPU ceilings per subagent (Linux)

A subagent is a child process of the phi that launched it, so by default it lives in the
**parent's cgroup**. On a Devbox that is the tmux pane's `tmux-spawn-<uuid>.scope`, and systemd's
default `OOMPolicy=stop` tears the whole unit down the moment the kernel OOM-kills *any* process
in it. On 2026-09-22 one subagent ran a bare `npm test` (jest + ts-jest, no worker cap) on a
48-core box: 47 workers × ~750 MB ≈ 22 GB on a ~30 GB VM with no swap. The kernel killed a 90 MB
chrome renderer, systemd killed the pane, and the phi session plus all ten background subagents
died with it.

Since `0.83.0-exo.53` the runner launches every child through
`systemd-run --user --scope --collect`, which execs the child **in place** (same PID, stdio and
PPID — nothing else in the runner changes) inside a fresh transient scope
`phi-subagent-<runId>.scope` with:

| Property | Default | Effect |
|---|---|---|
| `MemoryMax` | 30 % of host RAM, clamped to [2 GiB, 16 GiB] | Hard ceiling. A runaway fan-out is killed *inside the child's cgroup*; the parent's pane is never the victim. |
| `CPUQuota` | `max(4, CPUs ÷ 6)` CPUs (48 → 8) | Bandwidth, not pinning. libuv's `uv_available_parallelism` honours cgroup `cpu.max`, so `os.availableParallelism()` — what jest and vitest size their worker pools from — reports the quota. The fan-out never happens. |
| `OOMPolicy` | `continue` | One OOM-killed worker does not stop the child; the agent sees a failed command and can retry with an explicit cap. |

The same core count is exported to the child as `VITEST_MAX_THREADS`, `VITEST_MAX_FORKS`,
`VITEST_MAX_WORKERS`, `PYTEST_XDIST_AUTO_NUM_WORKERS` and `PI_SUBAGENT_WORKER_CAP` (only when
not already set), which also helps on hosts without systemd.

**It fails open.** Non-Linux, no `systemd-run`, no reachable user manager, a refused property, or
`subagents.childIsolation: "off"` all mean the child is spawned directly, exactly as before. The
host is probed once per process with a throwaway scope (`systemd-run … -- /bin/true`).

**Telemetry.** While an isolated child runs, the parent samples its cgroup every 2 s
(`memory.peak`, `memory.events oom_kill`). A ceiling hit shows up as a timeline entry, on the
run (`memoryPeakBytes`, `oomKills`), and as a `## Memory ceiling hit` section in the text the
model gets back — with the fix spelled out (`jest --maxWorkers=4`, `vitest --maxWorkers=4`,
`pytest -n 4`, `make -j4`). A child that was itself the OOM victim leaves no cgroup to read; an
isolated child that exits on a `SIGKILL` phi did not send is reported as a suspected ceiling hit
(`suspectedOomKill`).

**Kills sweep the scope.** When the watchdog, budget, `/subagents` viewer or session shutdown
kills a child, the SIGKILL escalation also runs `systemctl --user kill --signal=SIGKILL` on its
scope, so jest workers, headless browsers and dev servers the child left behind die with it
instead of lingering in the pane.

**Children watch their parent.** Before isolation, children died with the parent's cgroup. In
their own scope they would otherwise keep running (and spending) with nobody to deliver to, so
every child gets `PI_SUBAGENT_PARENT_PID` and exits when its PPID stops matching it (the kernel
reparents orphans). The guard stays inert when an intermediary sits between parent and child.

`settings.json` knobs:

```jsonc
{
  "subagents": {
    "childIsolation": "auto",   // "off" spawns children directly
    "childMemoryMax": "8G",     // bytes, "512M", "8G", "25%"; 0 / "off" removes the ceiling
    "childCpuCores": 8          // whole CPUs; 0 / "off" removes the quota
  }
}
```

`PI_SUBAGENT_ISOLATION=off` in the environment disables it for a whole process tree. Isolation is
the safety net, not permission to skip caps: tasks that run tests or builds should still pin
explicit worker counts.

## Usage accounting

In blocking mode, child usage (tokens, cache, cost) is reported back on the tool result's
`usage` field, so subagent spend is included in the parent session's totals (footer,
`/session`, RPC). In background mode the tool result exists before the children spend
anything, so the aggregate usage is put in the `subagent-results` message header and on the
board instead.

## For skills and swarms

`/use-luna`- / `/kimi-agents`-style fan-outs should call the tool instead of spawning `pi -p`
via bash:

```
subagent tasks=[
  { name: "ws-a", model: "exowatt/luna:max", task: "..." },
  { name: "ws-b", model: "exowatt/luna:max", task: "..." },
  ...
]
```

Short `name`s keep the board readable; duplicate names are uniquified (`luna:max #2`).

## Files

| File | Role |
|---|---|
| `extensions/subagents/index.ts` | Tool (background + blocking) + `/subagents` command + renderer wiring |
| `extensions/subagents/runner.ts` | Child process spawn + JSON event stream → live run state |
| `extensions/subagents/dashboard.ts` | Widget above editor + footer status, tickers, linger |
| `extensions/subagents/render.ts` | Board rows, renderCall/renderResult, settled sections |
| `extensions/subagents/viewer.ts` | Interactive `/subagents` viewer: select / inspect / kill / pin |
| `extensions/subagents/agents.ts` | Named-agent discovery (user + project scopes) |
| `extensions/subagents/model-policy.ts` | Subagent model policy: settings/env resolution, pattern matching, refusal text |
| `extensions/subagents/format.ts` | Theme-free formatting (tokens, cost, durations, tool one-liners) |
| `extensions/subagents/types.ts` | Run snapshot / details types shared by all of the above |
| `extensions/subagents/watchdog.ts` | Pure liveness/budget verdict logic + threshold resolution |
| `extensions/subagents/isolation.ts` | Per-child `systemd-run --scope` cgroup (MemoryMax/CPUQuota), probe, cgroup telemetry, parent-liveness guard |

Unit tests: `packages/coding-agent/test/subagents-extension.test.ts`,
`packages/coding-agent/test/subagent-model-policy.test.ts`,
`packages/coding-agent/test/subagents-watchdog.test.ts` (includes real child-process kill
paths), `packages/ai/test/stream-idle-guard.test.ts`.
