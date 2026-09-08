# Stall guard v4

The built-in stall guard checks the end of every model turn. It is structural-first and
runs for every model; it does not use `usage.reasoning` as a gate.

## Detection

A turn is eligible only when it ended without a tool call, or with only a `session_state`
call asserting `mid-work`. It must also be short and unstructured: no block-level Markdown,
fewer than three paragraphs, and fewer than 1,200 characters. A final question or decision
request is not a stall.

Within that shape, the guard fires for one of three cases:

1. **Empty output.** The turn stopped without useful text or a tool action.
2. **Telegraphic self-talk.** Fragment or self-instruction density, including leaked-reasoning
   forms, indicates that the model is planning instead of answering or calling a tool.
3. **A bare promise.** A short promise such as `Continuing.` or a fabricated status line such
   as `You have N tokens left` is not a completion.

## What it never nudges

`COMPLETE` and `BLOCKED` are not shields. A tool call, a report-shaped answer, or a question
or decision request still wins the structural checks. When background subagents are running,
a text-only stop is not nudged; the footer records that suppression instead.

## What the user sees

The continuation is not a rendered chat line. The footer shows `↻ stall guard: continued n/3`.
The guard allows at most three continuations per user prompt. After that it shows one dim cap
line and stays silent. The counter resets on the next user prompt.

The reminder sent to the next model request is an ephemeral custom message tagged
`<harness-reminder>`, at most two sentences. It is kept in the session for display and
forensics, but is dropped from later LLM context once a later assistant message exists and is
never included in compaction summaries. It is not replayed on later requests.

Set `PI_STALL_GUARD=off` to disable the guard.

## Why v4

A ten-day audit found 36 nudges: only 2 were real stalls and 31 were legitimate reports
(6% precision). The old reasoning-token gate did not discriminate, and the `COMPLETE` shield
allowed the 2026-09-08 dead session to evade detection. v4 moves the decision to turn shape,
keeps the reminder ephemeral, and makes the cap and visibility explicit.
