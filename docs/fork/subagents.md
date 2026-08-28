# Subagents

phi ships a built-in `subagents` extension (`packages/coding-agent/src/extensions/subagents/`,
wired like the hub extension with one line in `src/extensions/index.ts`). It makes subagents a
first-class, high-visibility feature: you always know whether subagents are running, what each
one is doing, on which model, and what it has consumed.

Upstream pi only offers subagents as a copy-paste example extension
(`examples/extensions/subagent/`), and our swarm skills (`/use-luna`, `/kimi-agents`) fell back
to headless `pi -p ... &` background processes — invisible from the parent session. This
extension replaces both: the skills' "use the session's subagent tool if present" branch now
always has one.

## Background by default: the main thread stays yours

In interactive sessions (TUI and RPC) the `subagent` tool **does not block the parent
agent**. It validates and spawns the children, returns a launch receipt immediately, and the
main thread is free: you can keep talking to the parent model, run other tools, even launch
more subagent groups while the first is running. When a group settles, its results are
delivered as a `subagent-results` message (a follow-up turn is triggered automatically), and
the parent model picks the work back up from there.

- Pass `background: false` on the tool call to get the old blocking behavior.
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

While any subagent is running, a **live board** is pinned above the editor:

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
| single | `{ task, name?, agent?, model?, cwd?, timeoutSeconds? }` | One child, result is its final answer |
| parallel | `{ tasks: [...], concurrency? }` | Up to 24 tasks, default concurrency 6 (max 12) |
| chain | `{ chain: [...] }` | Sequential; `{previous}` in a task is replaced with the prior step's output |

Two management verbs ride on the same tool, so the parent model never has to hunt PIDs with
`ps`/`kill`: `{"action":"status"}` returns a plain-text live board (status, stall flags, idle
time, usage, kill provenance), and `{"action":"kill","target":"<name|handle|runId>"}`
terminates one run through the same session-scoped kill handles the `/subagents` viewer uses.

Each task resolves its model in this order:

1. `model`: a direct reference, `provider/modelId[:thinkingLevel]` — e.g. `exowatt/luna:max`.
   Validated against the parent's catalog before anything spawns.
2. `agent`: a named agent definition (`~/.pi/agent/agents/*.md`, or `.pi/agents/*.md` with
   `agentScope: "both"` and a confirmation prompt) supplying system prompt, tools, and model.
3. Neither: the child **inherits the parent session's current model and thinking level**.

Children run as fresh `phi --mode json -p --no-session` processes (isolated context, no session
files), and the parent consumes their event streams live. Feads identity delegation is
opportunistic and fail-open: it never delays process launch. When `/no-feads` is active for
the parent session, the built-in runtime guard skips delegation, flares, and heartbeats
entirely, so spawning a child makes zero built-in Feads requests. See
[Feads coordination and `/no-feads`](../feads.md).

## Liveness watchdog and budgets

A child can wedge in ways that produce no error: a silently dead provider stream (connection
open, no bytes — the 2026-08-28 t03-ci incident: 1h26m of nothing) or a hung tool process
(a 19h e2e run). Two layers of defense:

1. **Stream idle timeout (all of phi, not just subagents).** `packages/ai` guards every
   provider stream: no stream event for `retry.streamIdleTimeoutSeconds` (default 300, `0`
   disables) aborts the transport and surfaces a *retryable* error, which the normal retry
   policy restarts. A wedged child therefore usually unwedges itself within minutes.
2. **Subagent liveness watchdog (the runner).** Any child stdout/stderr counts as proof of
   life (`--mode json` children emit events constantly when healthy). Total silence past a
   soft threshold flags the run **stalled** on the board and injects a `subagent-stall-note`
   into the parent thread; past a hard threshold the child is killed (SIGTERM → SIGKILL) and
   reported as a failure whose text says it was wedged and is safe to relaunch. Thresholds
   are tool-aware: quiet is tolerated far longer while a tool execution is outstanding
   (builds are legitimately silent) than while awaiting model output.

Every run also has a **wall-clock budget** (default 120 minutes): exceeded → killed and
reported, even if chatty. Raise it per task with `timeoutSeconds` (0 disables) for known-long
work, or change the default in settings.

`settings.json` knobs (all optional, minutes):

```jsonc
{
  "retry": { "streamIdleTimeoutSeconds": 300 },
  "subagents": {
    "watchdogEnabled": true,
    "stallSoftMinutes": 5,      // silent while awaiting model output → flagged stalled
    "stallHardMinutes": 15,     // → auto-killed
    "toolStallSoftMinutes": 20, // silent while a tool execution is outstanding
    "toolStallHardMinutes": 60,
    "maxRunMinutes": 120        // wall-clock budget; 0 disables
  }
}
```

A watchdog/budget kill unblocks the group delivery too: the finished lanes' results no longer
wait on a wedged sibling.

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
| `extensions/subagents/format.ts` | Theme-free formatting (tokens, cost, durations, tool one-liners) |
| `extensions/subagents/types.ts` | Run snapshot / details types shared by all of the above |
| `extensions/subagents/watchdog.ts` | Pure liveness/budget verdict logic + threshold resolution |

Unit tests: `packages/coding-agent/test/subagents-extension.test.ts`,
`packages/coding-agent/test/subagents-watchdog.test.ts` (includes real child-process kill
paths), `packages/ai/test/stream-idle-guard.test.ts`.
