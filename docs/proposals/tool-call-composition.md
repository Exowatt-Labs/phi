---
title: Composing dependent tool calls in one turn
status: draft
author: Tim Child
created: 2026-09-15
---

# Composing dependent tool calls in one turn

!!! note "This is a snapshot, not a recommendation"
    Written 2026-09-15 from an exploratory session, deliberately short and
    deliberately **not** a design. It records *what the problem is*, *what the
    prior art was called*, and *where phi's seams actually are* — so that if
    this comes back around, the survey does not have to be redone. It does not
    claim the shapes sketched here are the right ones. By the time there is a
    real use case, the use case should pick the shape.

## The observation

A long chain of MCP calls in a transcript is slow because each call is a full
model round-trip. Two different things get conflated when that happens:

1. **Independent calls that were not batched.** phi already runs sibling tool
   calls from one assistant message concurrently, so this is model behaviour,
   not a harness limit — and it is the larger and cheaper win of the two.
2. **Genuinely dependent calls.** `route → select → create`, `create epic →
   create children referencing its id`, `read → decide → write`. Each needs the
   previous result, so each costs a round-trip today even when no *judgement*
   happens in between.

The interesting question is (2): when the dependency is deterministic, could the
model emit the whole chain in one output and have the harness resolve it?

## Prior art, in two families

**A. Declarative plan with variable references.** The model emits a DAG in one
output, with placeholders where a later step consumes an earlier result; a
runtime resolves dependencies and dispatches independents in parallel.

- **LLMCompiler** (2023) — task DAG with `$1`/`$2` refs and a task-fetching
  unit; reported multi-fold latency reductions on multi-tool workloads.
- **ReWOO** (2023) — planner writes the plan with `#E1`/`#E2` evidence
  variables, a worker executes, a solver reads only the final evidence. The win
  is as much token cost as latency: intermediate observations never re-enter the
  reasoning loop.
- Plan-and-Execute (LangChain), Semantic Kernel's Handlebars planner, RestGPT.

No major model API supports inter-call references natively — Anthropic
`tool_use` and OpenAI function calling both expose flat, independent call
blocks. This is always harness-level.

**B. Code as the composition layer.** Instead of a DAG DSL, the model writes a
short script in which tools are ordinary functions.

- **CodeAct** (2024) and HuggingFace's `CodeAgent` — actions as executable
  code; measurably better than JSON tool calls on multi-step tasks.
- **Anthropic, "Code execution with MCP"** (late 2025) — expose MCP servers as
  a filesystem of typed modules and let the model script against them; the
  headline was a large context reduction, because intermediate results stay in
  the sandbox.
- **Cloudflare "Code Mode"** (2025) — same thesis, MCP schemas → a TS API run
  in a sandboxed isolate.

Family B looks strictly more expressive: filtering, conditionals, loops, error
handling and partial failure come free, and a three-step chain is three lines.
Family A's only real advantage is that each step stays individually visible and
individually approvable.

> Worth noting: **`bash` is already a code-mode tool for anything with a CLI.**
> A pipeline of CLI calls is a dependent chain resolved in one model output, no
> new machinery at all. Much of the pressure for this feature comes from
> capabilities that exist *only* as MCP tools, where that door is shut.

## Where phi's seams are (as of 2026-09-15)

The durable part of this note. Citations are to this repo at the time of
writing.

| Piece | State |
|---|---|
| Tool-call dispatch | `executeToolCalls` — `packages/agent/src/agent-loop.ts:434`; parallel path via `Promise.all` at `:514` |
| Sequential mode | `config.toolExecution === "sequential"`, or any tool in the batch declaring `executionMode: "sequential"` (`agent-loop.ts:441`) — one sequential tool serialises the whole batch |
| Unified registry of executable tools | exists, and already includes MCP tools: `AgentSession._toolRegistry` — `packages/coding-agent/src/core/agent-session.ts:510`, built at `:3378`. MCP tools enter via `pi.registerTool()` from `packages/coding-agent/src/extensions/mcp/tools.ts:97` |
| Direct MCP invocation, bypassing the model | already exists: `callTool(name, args, signal)` — `packages/coding-agent/src/extensions/mcp/client.ts:36`; sessions owned by `McpManager`, `extensions/mcp/index.ts:38` |
| Extension-facing executable handle | **missing — the one blocking gap.** `pi.getAllTools()` returns `ToolInfo`, defined as `Pick<ToolDefinition, "name" \| "description" \| "parameters" \| "promptGuidelines">` (`packages/coding-agent/src/core/extensions/types.ts:1676`) — `execute` is deliberately stripped, and there is no `pi.getTool` / `pi.callTool` |
| Existing composition machinery | none. No DAG executor, no placeholder substitution between tool calls, no code-mode tool. The `subagent` tool's `chain` mode with `{previous}` chains *subagents*, not tool calls; `$1` substitution exists only for prompt-template arguments |

So the enabling change is small and singular: **expose an executable handle to
extensions** (something like `pi.callTool(name, args, signal)`). With that, both
shapes are an extension rather than core surgery.

## The parts that are actually hard

Not the plumbing:

- **Permissions.** Preflight is sequential precisely so approvals work per
  call. A chain hides N calls behind one approval — either the plan gets
  approved up front (weaker guarantee) or the single-round-trip promise breaks.
- **Observability.** Inner calls would not emit `tool_call` / `tool_result`
  extension events or reach tool renderers unless routed through the same path,
  so the UI shows one opaque box where there were N legible steps.
- **File mutation.** Anything writing files must join
  `withFileMutationQueue()` or it races built-in `edit`/`write`.
- **Sandboxing.** Code mode wants isolation, and phi's stated position is that
  a partial in-process sandbox is worse than none (`docs/security.md`). Real
  isolation means a subprocess or container — which ties this to the devbox
  direction rather than being independent of it.

## Why not now

- The immediate motivation was slow feads sessions, and most of that gap closes
  by batching independent calls — no feature needed.
- The example that prompted this (`board_route → context → create`) turned out
  to be a *bad* candidate: `board_route` returns scored candidates and the agent
  is meant to judge. Auto-taking the top candidate would encode a shortcut as
  policy. Deterministic chains in that domain are the fan-outs (N × show +
  comments, closing N children), which are already parallelisable.
- The genuinely valuable claim — intermediate results never entering context —
  is a context-cost argument, not a latency one, and we have not measured what
  it would actually save us.

## What would make this worth revisiting

- A workload where a dependent chain is long *and* its intermediate results are
  large (the Anthropic context-collapse case), with numbers attached.
- Sandboxed execution arriving for another reason (devbox, containerisation),
  which removes code mode's main cost.
- An MCP-only capability we need to script against, with no CLI equivalent.
- Upstream `pi` growing a tool-invocation API, making the gap above moot.

## Open questions

- Is the right primitive a code-mode tool, or just **CLIs for the things we
  chain most** — pushing the problem back to `bash`, which already works?
- If a chain is one tool call, what is the unit of permission, and can a
  chain be made legible enough that a reviewer of the transcript still sees
  what happened?
- Does `pi.callTool` belong upstream (a general capability) or in the fork
  delta? Upstream is the better home if it is genuinely general.
