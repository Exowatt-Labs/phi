# Context budget and checkpoints

The built-in `context-budget` extension makes long-running TUI sessions predictable without
asking the model to stop work early. It is active when `PI_TUI_MODE=1`, or when an embedding host
such as P3 Code sets `PI_CONTEXT_BUDGET=on`; set `PI_CONTEXT_BUDGET=off` (or `0`/`false`) to opt
out. Embedders that set neither flag do not get the extension, its budget messages, or the
`checkpoint` tool.

## The compaction ladder

The ladder is deliberately quiet until the context is genuinely useful to compact:

1. **Prune at 50%.** phi can remove old tool-result payloads without a summarizer call. This
   is the cheap first rung and keeps a tool-heavy run from paying to summarize data that is no
   longer useful.
2. **Open the window at 80% of the hard line.** The hard line is the effective context window
   minus the reserved response budget. The effective window is the model's raw window capped by
   `compaction.softCeilingTokens` (or the raw window when that setting is `0`). The open point is
   `floor(0.8 × hard line)`. Crossing it prepares a background summary while the run continues;
   the budget line tells the model when the window is open and when to call `checkpoint()`.
3. **Budget line.** At 60%, when the window opens, and at each additional 5% of effective
   context, phi sends the model a hidden, ephemeral budget line. A checkpoint also causes the
   line to be sent at the next turn boundary. The line is hysteretic: moving from 60% to 61% or
   62% does not repeat it; 65% does.
4. **Checkpoint or run end.** Once the window is open, the model should call `checkpoint()` at
   a natural boundary. phi applies the background summary then. If the model never calls it,
   the summary is applied when the run ends.
5. **Hard line.** At `effectiveWindow - reserveTokens`, phi forces compaction so the next request
   has room for its prompt and response.

The ladder is a continuation aid, not a task budget. Never stop a task merely because a budget
line appeared.

## The budget message

The message is hidden from the terminal transcript and marked ephemeral. It is delivered to the
next model request as:

```text
<context-budget>Used 231k of 300k effective context (1m raw). The compaction window is open (227k–284k). At your next natural boundary call checkpoint(); phi compacts for you at 284k or when this run ends. Never artificially stop any task early regardless of the context remaining.</context-budget>
```

Token counts use compact `k`/`m` formatting. The effective and raw windows are both shown so a
soft ceiling is not mistaken for the provider's advertised capacity.

## `checkpoint()`

Call `checkpoint` when a sub-task has resolved or work is converging — a PR merged, tests green,
a phase done, or immediately before a long-running command — and only once the budget line says
the window is open. Never call it mid-edit, mid-derivation, or while stuck. Below the window it
only records notes. If it is never called, phi compacts at the hard line or at run end.

- `notes` (required, at most 8,000 characters): what a fresh context needs — goal, decisions,
  current state, and next steps.
- `keep` (optional): file paths or constraints to carry verbatim across compaction.
- `mode` (optional, defaults to `summarize`): `summarize` applies the background summary;
  `fresh` starts a clean context with `notes` as the handoff.

The result says `Checkpoint recorded.` and carries the compaction request to the session runtime.
A checkpoint below the window is still useful: it records the handoff and prompts a fresh budget
line at the next turn boundary.

Checkpoint `keep` items are pinned context. Along with the first user message and any strings
returned as `pinned` by `session_before_compact`, they are re-emitted verbatim in a
`pinned-context` message immediately after the summary.

## Environment flags

- `PI_CONTEXT_BUDGET=on` enables the ladder in any mode, so an embedding chat UI can opt in
  without `PI_TUI_MODE`, which also switches tool descriptions and rendering to the terminal.
  `1`, `true`, and `yes` are accepted aliases. P3 Code sets it for the sessions it launches.
- `PI_CONTEXT_BUDGET=off` disables the extension, including in TUI mode. `0` and `false` are
  accepted aliases.
- With `PI_CONTEXT_BUDGET` unset, the ladder follows `PI_TUI_MODE=1`. Accepted truthy spellings
  are `1`, `true`, `on`, and `yes`.
- `PI_COMPACTION_SOFT_CEILING_TOKENS=<n>` sets the default soft ceiling for hosts that launch phi
  (P3 Code uses 500000). A model's `compaction.softCeilingTokens` in `models.json` and the
  `compaction.softCeilingTokens` setting both take precedence; `0` uses the raw window.

## Compaction statistics

`scripts/compaction-stats.mjs <sessions-dir> [--days 30]` reads session JSONL files and summarizes
how the ladder behaves over a time range. It is intended for tuning thresholds and checking that
background summaries are buying continuity rather than hiding work. Its columns include:

- `tokensBefore` — estimated context tokens immediately before the compaction;
- `trigger` — the ladder event that caused it (for example prune, window-open, hard line,
  checkpoint, or run-end);
- `mid-run vs run-end` — whether the summary happened while the run was active or at settlement;
- `post-compaction context` — the context size after the summary or fresh window;
- `summarizer cost` — token/cost usage of the background summarizer;
- `re-read files` — files the follow-on work had to read again after compaction.

The command is read-only: it scans existing sessions and does not alter them.
