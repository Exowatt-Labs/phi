# `/btw` — non-blocking side questions

`/btw` lets you ask a question while the main agent turn is still running. The side
answer appears in a panel above the prompt and never interrupts the main turn.

Reverse-engineered from Claude Code v2.1.220 and re-implemented in phi with deliberate
differences noted below.

---

## Usage

```
/btw <question>
/btw                   # bare — reopens the last answer without a new query
```

Examples:

```
/btw what does EINTR mean
/btw why does Python's GIL exist
/btw                   # re-show the previous answer
```

---

## How it works

### Non-blocking dispatch

The handler fires the side LLM call in a detached async IIFE that is **never awaited**.
The main agent turn keeps streaming; the prompt input stays visible. The side call has its
own `AbortController`; closing the panel aborts only the side request — the main turn is
unaffected.

### One turn, no tools

The side call is a single direct completion with no agent/tool loop. Tools are not passed to the call; if a provider nevertheless returns a tool call, phi shows a synthetic "side questions cannot use tools" answer. The system
reminder in the injected user message instructs the model: separate lightweight agent, main
agent is NOT interrupted, NO tools, one-off response, never promise actions, say
"I don't know" rather than offer to investigate.

### Context snapshot

At dispatch time the handler snapshots:

1. `sessionManager.buildContextEntries()` — the already-compaction-applied transcript
   (entries from the last compact boundary onward, or the full transcript if no compaction
   has occurred).
2. Any trailing assistant message with `stopReason === "pending"` (in-progress stream)
   or `stopReason === "toolUse"` with no matching `toolResult` following it
   is **dropped** before building the side call's message list. An incomplete or
   unmatched turn is never sent to the model.

The main system prompt is reused unchanged (preserving the cache prefix). The
side-question rules arrive as a `<system-reminder>` block inside a prepended **user
message**, not as a second system prompt.

### Thread history

Up to `btw.maxHistory` (default 20) previous Q&A pairs are replayed as plain
user/assistant messages before the new question. Consecutive `/btw` calls are therefore
follow-ups in one side thread.

History is **in-memory** for the session. It is not part of the main LLM context and never
affects the main turn's token count.

### Model

The model used is `btw.model` from settings (see [Settings](#settings)). Default: the
current main-session model — identical to Claude Code's behaviour. Switch it to a cheaper
model (e.g. `exowatt/luna`) to make side questions nearly free.

### Usage accounting

The side call accumulates real token usage. Unlike Claude Code (which discards it), phi
**shows the usage in the panel** (`$0.0021 · 12k in / 300 out`) and **excludes it from
session totals**. Session totals reflect only the main agent turns. This is intentional:
the numbers are visible but not double-counted.

---

## Panel and keys

The answer appears in an ephemeral widget above the prompt (not a transcript entry). It is
never written to the main LLM context.

| Key | Action |
|---|---|
| `←` / `→` | Navigate history (previous / next answer) |
| `↑` / `↓` | Scroll the current answer |
| `c` | Copy the current answer to the clipboard |
| `x` | Clear all `/btw` history |
| `Esc` (streaming) | Fire the main stream abort (panel stays open) |
| `Esc` (idle) | Close the panel |
| `Enter` / `Space` | Close the panel |
| `f` | Promote (see below) |
| `a` | Adopt into current session (see below) |

Closing the panel appends nothing to the main transcript.

### Bare reopen

`/btw` with no arguments reopens the last answer without issuing a new query. If there is
no previous answer the command is a no-op.

### Esc routing

When the main agent is **streaming**, pressing `Esc` while the panel is focused
fires the main stream abort (same as pressing `Esc` in the editor). The panel
remains open so you can still navigate history or read the side answer. When the
main agent is **idle**, `Esc` closes the panel as usual.

---

## Persistence

When `btw.persist` is `true` (default), each completed answer is also appended to the TUI
transcript as a `btw`-typed entry. These entries:

- survive session restarts and appear in the session history display;
- are **never** included in the LLM context (they are TUI-only records);
- are rendered distinctly from normal conversation turns with a built-in renderer
  (overridable via `pi.registerEntryRenderer("btw", ...)` in an extension);
- if the main agent is streaming when the side call completes, the persist write is
  deferred until after the active turn ends to avoid mid-turn session writes.

Set `btw.persist: false` to return to fully ephemeral behaviour (Claude Code's default).

---

## Promote — `f`

`f` copies the current Q&A into a **new session file** created in the background:

- A new session file is created in the same session directory, titled `btw: <question>`.
- The new session file receives a copy of the current conversation context (compacted)
  plus the Q&A pair appended as real LLM-visible `user`/`assistant` messages.
- The current session and its main turn are **completely unaffected** — the current
  runtime session is never replaced or aborted.
- After creation, the session is immediately available in `/sessions` for later resumption.

This is the only way a `/btw` answer escapes the side panel into a durable session context.

---

## Adopt — `a`

`a` injects the Q&A into the **current** session as a custom message with
`deliverAs: "nextTurn"`. On the next main-agent turn, the model sees the Q&A as if it had
been part of the conversation.

Claude Code has no equivalent for this. Use it when the side answer is relevant enough to
influence the ongoing main turn — without spawning a new session. This is a normal
`nextTurn` custom message; it is different from the stall guard's ephemeral harness reminder,
which is not replayed into later model requests. See [Stall guard v4](fork/stall-guard.md).

---

## Settings

In `~/.pi/agent/settings.json`:

```json
{
  "btw": {
    "model": "exowatt/luna",
    "persist": true,
    "maxHistory": 20
  }
}
```

| Key | Type | Default | Description |
|---|---|---|---|
| `btw.model` | `string` | current main model | Model for side queries. Any `provider/modelId[:thinking]` string phi has auth for. |
| `btw.persist` | `boolean` | `true` | Append completed answers to the TUI transcript as non-context entries. |
| `btw.maxHistory` | `number` | `20` | Maximum Q&A pairs kept in the in-memory side thread. Oldest pairs are dropped when the cap is reached. |

---

## Extension spike path

Phase 0 is preserved as the runnable reference extension at
`packages/coding-agent/examples/extensions/btw.ts`. It uses `pi.registerCommand("btw", …)`
and `ctx.ui.setWidget("btw", …)` to document and validate the original spike. Run it
explicitly with `phi -e packages/coding-agent/examples/extensions/btw.ts`; do not install it
permanently because the built-in command owns `/btw`. The spike uses a widget and punts on
history navigation, promotion, and the dedicated scrollable panel; those capabilities live
in the built-in implementation.

---

## Implementation status

| Phase | Scope | Status |
|---|---|---|
| 0 | Extension spike — basic dispatch, context snapshot, one-turn call, widget UI, bare reopen | Shipped |
| 1 | Built-in: `BtwPanel` TUI component, history nav `←/→`, scroll, `c`/`x`, settings, usage in panel | Shipped |
| 2 | Promote (`f`) new session, Adopt (`a`) next-turn inject | Shipped |

Open questions from the plan are resolved: default
model is main-model (CC parity, overridable via `btw.model`); persistence defaults on;
`Esc` fires the main stream abort when streaming (panel stays open) and closes the panel
when idle.
