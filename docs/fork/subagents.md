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

The transcript tool row shows the same board live (collapsed) and, expanded (`ctrl+o`), each
agent's full step timeline, final output rendered as markdown, and per-agent usage. Everything
is persisted in the tool result, so a resumed session renders the same board.

`/subagents` pins a durable snapshot of the current (or last settled) board into the
transcript.

## The `subagent` tool

Three modes, exactly one per call:

| Mode | Shape | Behavior |
|---|---|---|
| single | `{ task, name?, agent?, model?, cwd? }` | One child, result is its final answer |
| parallel | `{ tasks: [...], concurrency? }` | Up to 24 tasks, default concurrency 6 (max 12) |
| chain | `{ chain: [...] }` | Sequential; `{previous}` in a task is replaced with the prior step's output |

Each task resolves its model in this order:

1. `model`: a direct reference, `provider/modelId[:thinkingLevel]` — e.g. `exowatt/luna:max`.
   Validated against the parent's catalog before anything spawns.
2. `agent`: a named agent definition (`~/.pi/agent/agents/*.md`, or `.pi/agents/*.md` with
   `agentScope: "both"` and a confirmation prompt) supplying system prompt, tools, and model.
3. Neither: the child **inherits the parent session's current model and thinking level**.

Children run as fresh `phi --mode json -p --no-session` processes (isolated context, no session
files), and the parent consumes their event streams live.

## Usage accounting

Child usage (tokens, cache, cost) is reported back on the tool result's `usage` field, so
subagent spend is included in the parent session's totals (footer, `/session`, RPC) instead of
disappearing into a background process.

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
| `extensions/subagents/index.ts` | Tool + `/subagents` command + entry renderer wiring |
| `extensions/subagents/runner.ts` | Child process spawn + JSON event stream → live run state |
| `extensions/subagents/dashboard.ts` | Widget above editor + footer status, tickers, linger |
| `extensions/subagents/render.ts` | Board rows, renderCall/renderResult, expanded sections |
| `extensions/subagents/agents.ts` | Named-agent discovery (user + project scopes) |
| `extensions/subagents/format.ts` | Theme-free formatting (tokens, cost, durations, tool one-liners) |
| `extensions/subagents/types.ts` | Run snapshot / details types shared by all of the above |

Unit tests: `packages/coding-agent/test/subagents-extension.test.ts`.
