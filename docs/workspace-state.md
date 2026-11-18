# Workspace state — how a session hands back

phi emits one **workspace-state** record per hand-back so the Forca sidebar, Feads, and
P3 can distinguish completion, a pending human decision, background work, and a
permission block. Its wire format follows the [workspace-state contract
v1](https://dev-tools.docs.exowatt.com/proposals/workspace-state-contract/).

## `session_notes`: sticky facts, not an end-of-turn tool

`session_notes({feads_epic?: string, open_items?: string[]})` records the session's Feads
tracking epic and follow-ups flagged but not filed. Call it whenever either changes,
at any point in a turn. It does **not** end the turn or assert an `end_state`.
Omitting a field keeps its previous value; `feads_epic: ""` and `open_items: []` clear
those fields. Notes remain sticky across turns and restart: each update appends a
`workspace-state-notes` custom entry, and the latest entry on the active session
branch is restored at `session_start`.

A successful Feads epic-create tool result also sets `feads_epic` when unset (from
the returned issue id). This does not override an epic explicitly recorded in notes.
The tool name must match `feads.*create` and its input must have `issue_type: "epic"`.

## Automatic end-state classifier

At every `agent_settled`, phi classifies the turn through an isolated, tool-less
`ctx.sideQuestion` call. The default model is `exowatt/luna`, configurable with
`sessionState.model`. It receives the last eight session messages (tool results
trimmed to about 600 characters, thinking blocks omitted), the last three prior
`workspace-state` records, current sticky notes, and the final assistant text.
Input is bounded to about 12k characters of context plus the final message. Prior
records describe earlier turns, not an assertion for the current one. Input is
untrusted evidence, not classifier instructions.

The states mean:

- **`complete`** — finished, with no decision requested.
- **`awaiting-human`** — the final message asks for a choice, decision, approval,
  or answer. The record's `question` is the specific self-contained ask.
- **`mid-work`** — the agent handed back while background work it launched
  (subagents or watchers) is still running and will report back. A plan for
  later work does not count.
- **`blocked-approval`** — stopped waiting for permission the agent cannot
  grant itself.

Set `sessionState.classifier` to `"heuristic"` to opt out of the LLM. The same
local heuristic is used when the side-question channel is unavailable, times out
after 15 seconds, throws, or returns invalid JSON. It recognises a final question
or explicit decision request as `awaiting-human`, otherwise `complete`; it does
not infer `mid-work` or `blocked-approval` without an LLM. The record is always
emitted, even after a classifier failure.

```json
{
  "sessionState": {
    "classifier": "llm",
    "model": "exowatt/luna"
  }
}
```

## Terminal mode — `PI_TUI_MODE`

Set `PI_TUI_MODE=1` (or `true`, `on`, `yes`) when the human reads phi's terminal.
At settle, an `awaiting-human` record prints `Waiting on you: <question>` as a
warning notification, even with minimal tool display; other states print
nothing. Without terminal mode, embedders display the record on their own
cards. `session_notes` has the same tool description in either mode; the
`loop_control` description keeps its separate terminal variant and is unchanged.
Terminal mode also offers the `inline_display` tool, which paints frames into the
transcript; see [Inline display](inline-display.md).

## Record and supersession

At settle phi appends a custom `workspace-state` entry to the session:

```json
{
  "v": 1,
  "session_id": "0194f0a2-...",
  "session_file": "/Users/you/.pi/agent/sessions/....jsonl",
  "cwd": "/Users/you/github/phi",
  "host": "workstation.local",
  "end_state": "awaiting-human",
  "question": "Promote to LKG, or hold for CI?",
  "open_items": ["backfill the docs"],
  "feads": { "epic": "forca-w8u" },
  "source": "classifier",
  "ts": 1764500000000
}
```

`question` appears only for `awaiting-human`. `open_items` and `feads` are
omitted when empty; they come from sticky notes, **not** a classifier guess.
`source` is always `"classifier"` for new records. The append-only entry is the
durable copy for offline consumers. At the next `agent_start` the current
record is superseded and cleared from in-process consumers; notes remain.

## Consumers

**P3 Code** reads the `workspace-state` entry off the RPC `entry_appended`
event (`apps/server/src/provider/phi/PhiWorkspaceState.ts`, `PhiAdapterV2.ts`)
and persists it as a `workspace_state` turn item: the never-folded timeline
card, the header chip, the sidebar **Input** badge and the threads MCP
`needs-you` status all derive from it. `awaiting-human` is a **passive**
hand-back there — never a pending question that blocks the composer; see
p3code `docs/internals/exowatt-delta.md`. The record shape above is the
contract between the two repos: change both or neither, and keep the field
names stable (`end_state`, `question`, `open_items`, `feads.epic`, `source`).

**Superview / Forca** receives `endState` and `question` (camelCase in the feed)
while the record applies, and clears them at supersession.

**Feads** binds any record with an epic to its workspace using `update` with
`workspace_dir`, `session_id`, and `host`. This happens once per session and
epic regardless of end state; re-pointing the session binds the new epic.
For `awaiting-human` with an epic, it also comments
`[workspace-state] awaiting-human: <question>` and sets the epic to `blocked`.
On the next turn it restores `in_progress` only for statuses phi itself set.
A classified question with no epic still reaches Superview but makes no
board write. The sink is fail-open, honours
[`/no-feads`](feads.md#no-feads-is-a-runtime-guard), and does nothing without
`FEADS_AGENT_TOKEN`; it writes via the Feads MCP surface, not REST.

Only the main session emits records. A subagent's turn ending is not a
hand-back to the human and cannot block the parent's epic.
