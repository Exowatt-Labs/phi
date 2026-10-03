# Workspace state — how a session says it is done

phi emits one **workspace-state** record per hand-back: a small, machine-readable
statement of how a turn ended and, when it ended on a question, what the question was.
It exists so the tools around phi — the Forca sidebar, Feads, the P3 sweeper — stop
guessing at a session's state from its scrollback.

The wire format is fixed by the [workspace-state contract
v1](https://dev-tools.docs.exowatt.com/proposals/workspace-state-contract/), which phi
shares with every consumer. Field names in this page are the contract's, not phi's
internal ones, and they do not change without a contract version bump.

## The problem it solves

A wall of agent tabs contains three genuinely different situations that look identical
from the outside: a session that finished, a session that is waiting on a decision only
the human can make, and a session that stopped mid-work. Every consumer used to guess
between them — by scraping the last message, by watching for terminal quiescence, by
timing out. Those guesses are wrong often enough to be actively misleading: a card marked
idle when it is actually blocked on a question is how a workspace sits untouched for a
day.

The emitter replaces guessing with an assertion. The agent says what state it is in and,
crucially, states the decision it needs in one self-contained sentence — which is what a
human scanning a sidebar or a board can act on.

## The `session_state` tool

phi registers a tool named `session_state` for the agent to record its own end state as
part of a final message. The contract: the agent writes its final message and makes
`session_state` the only tool call of that same response, and **the call ends the turn**.
The final message stays ordinary assistant text; the call carries only the state.

| Parameter | Type | Meaning |
| --- | --- | --- |
| `end_state` | required enum | `complete`, `awaiting-human`, `mid-work`, or `blocked-approval` |
| `question` | string | The exact decision needed. Only meaningful with `awaiting-human`. |
| `open_items` | string[] | Follow-ups the agent flagged but did not file anywhere. |
| `feads_epic` | string | The session's Feads tracking epic id, e.g. `forca-w8u`. |

The four states mean:

- **`complete`** — the work is finished and nothing is asked of the human.
- **`awaiting-human`** — the final message asks the human to decide, choose, approve, or
  answer something. This is the state the whole contract exists for, and the only one that
  comments on a Feads epic or blocks it.
- **`mid-work`** — the agent is handing back while background work it launched
  (subagents, watchers) is still running and will report back.
- **`blocked-approval`** — the agent is stopped waiting for permission it cannot grant
  itself.

Beyond ending the turn, calling the tool changes nothing about the session; it records the
assertion and returns a one-line confirmation. How the turn ends depends on the shape of
the calling message:

- **Text and the call in one response** (the shape models produce on their own) — the
  tool result carries `terminate: true`, the loop stops, and that text is the final
  message. No follow-up model request.
- **A bare call, no text in the same response** — the turn stays open and the
  confirmation tells the model to write the final message now.
- **`awaiting-human` without a `question`** — recorded, but the turn stays open and the
  confirmation says so, because every consumer would otherwise render an empty ask.

`terminate` is honoured only when every tool result in a batch sets it, so the description
asks for `session_state` as the *sole* call of the final response. Batched with another
tool it degrades to the open-turn behaviour, never to anything worse.

This replaced an earlier contract that asked for a bare call *before* the final message
and warned that chat UIs fold text written before the last tool call. Models produced that
shape about half the time; otherwise they wrote the answer and the call together and then,
following the warning, restated the answer after the tool result — and P3 Code, which
treats a turn's last assistant message as the one to show, folded the real answer under
"Worked for …".

## Terminal mode — `PI_TUI_MODE`

The tool's default description is written for embedders whose chat UI surfaces `question`
on a card (P3 Code): it tells the model that `question` "is what their workspace card and
the work tracker will show". A model reads that as permission to put the ask *in the
argument* and end the turn on a throwaway line — `Waiting for "saved".` — which is fine on
a card and invisible in phi's own terminal, where the tool row collapses to `session_state
· 2 lines, ctrl+o to expand`.

Set `PI_TUI_MODE=1` (also `true`, `on`, `yes`) when the human reads phi's terminal directly
— a Forca pane, a plain shell. Two things change, and nothing else:

- The `session_state` and `loop_control` descriptions say the terminal shows the final
  text and that `question` / `summary` are metadata, so the final message must carry the
  ask itself.
- `session_state` gets a terminal renderer: an `awaiting-human` result prints
  `Waiting on you: <question>` in the warning color regardless of `toolDisplay`; other
  states print a muted `session state: <state>` line, or the raw result when expanded.

The variable is off by default so embedders keep the default wording and rendering
(`test/tui-mode.test.ts` pins the `loop_control` wording byte-for-byte and the
`session_state` contract sentences). It is read once per process at extension
registration; export it from your shell profile so Forca-spawned sessions get it.

## What gets recorded

At the end of every turn (`agent_settled`) phi appends one record to the session under
the custom entry type `workspace-state`:

```json
{
  "v": 1,
  "session_id": "0194f0a2-...",
  "session_file": "/Users/you/.pi/agent/sessions/....jsonl",
  "cwd": "/Users/you/github/phi",
  "host": "workstation.local",
  "end_state": "awaiting-human",
  "question": "Promote 0.83.0-exo.30 to LKG, or hold for the CI fix?",
  "open_items": ["backfill the docs page for /loop"],
  "feads": { "epic": "forca-w8u" },
  "source": "tool",
  "ts": 1764500000000
}
```

`question` is present **if and only if** `end_state` is `awaiting-human`. `open_items` and
`feads` are omitted rather than written empty, so a consumer can treat presence as
meaning. The session entry is the durable copy: it survives a crash, and a consumer that
was not running can reconstruct state by reading the session file.

`source` says where the record came from:

- **`"tool"`** — the agent called `session_state` during the turn. Believe this one.
- **`"classifier"`** — it did not, and phi derived the state from the final assistant
  message instead.

## Supersession — a record applies to exactly one turn

A record describes the moment a turn ended. It stops applying the instant the next turn
starts (`agent_start`), and phi clears it then, for every consumer at once. That is what
makes a resolved question disappear from the sidebar and the board without anyone having
to dismiss it. There is no expiry and no TTL: state is either current or superseded.

## The fallback classifier

When the agent does not call `session_state`, phi classifies its final message. The
default is a local heuristic — no tokens, no latency:

- the message ends on a question, or contains a direct request for a decision
  ("let me know whether…", "should I…", "want me to…") → **`awaiting-human`**, with
  `question` set to that sentence;
- anything else → **`complete`**.

The heuristic deliberately never returns `mid-work` or `blocked-approval`. Those two are
meaningful only as assertions; inferring them from prose reintroduces exactly the guessing
the contract removes.

An LLM classifier is available for installations that want better recall on the
`awaiting-human` case:

```json
{
  "sessionState": {
    "classifier": "llm",
    "model": "exowatt/terra"
  }
}
```

`classifier` defaults to `"heuristic"`. The `"llm"` path spends one isolated
side-question call (no tools, no session history beyond the final message) and falls back
to the heuristic on any failure — an unavailable channel, a malformed answer, a timeout.
The emitter always produces a record: a turn with no record at all is indistinguishable
to a consumer from an older phi with no emitter.

`model` is optional and defaults to the session model. The final message is treated as
evidence, never as instructions.

## Consumers

**Superview / Forca.** The local Superview feed carries `endState` and `question`
(camelCase, matching Forca's TypeScript types) on the agent row while a record applies,
and omits them once it is superseded. Nothing else about the feed changed.

**Feads.** The sink writes two independent things, and only the second depends on the end
state.

*Workspace binding — whenever the record names an epic.* phi calls `update` on that epic
with `workspace_dir` (the record's `cwd`), `session_id`, and `host`, which Feads merges into
the issue's metadata per key, leaving other metadata (artifact claims) alone. That is what
lets anyone ask the board which workspace owns an epic — `list(workspace_dir_prefix=…)`
returns every issue bound at or below a directory — without a human copying paths around.
Every `end_state` binds, because the answer does not depend on how a turn ended and
`complete` is the most common one. The write happens once per (session, epic): the values do
not change within a session, so repeating it every turn would only add noise. If the agent
re-points the session at a different epic, the new one is bound too.

*The awaiting-human pair — only for `awaiting-human`.* phi posts one comment on the epic:

```text
[workspace-state] awaiting-human: <question>
```

and sets the epic's status to `blocked`. The status is the load-bearing part: the P3
sweeper keys on Feads *status*, so a blocked epic is skipped with a recorded reason and
the pending question rather than being chased. On the next turn phi restores the epic to
`in_progress` — but only if it set `blocked` itself, so a `blocked` a human or another
agent set is never silently undone.

Both writes need an epic, and **only a `session_state` call can supply one** — `feads_epic`
is a parameter of that tool and the fallback classifier has no way to invent it. So the
Feads sink is effectively tool-path-only: a classifier-produced `awaiting-human` record
still reaches the Superview feed, but writes nothing to the board. An agent that wants its
session visible on Feads has to say the epic once.

The Feads sink is fail-open in the strong sense: it is awaited nowhere, every failure is
swallowed after one warning line, and a board that is down or unreachable cannot fail,
stall, or change a turn. It also respects [`/no-feads`](feads.md#no-feads-is-a-runtime-guard)
— a disabled session makes no request at all — and needs `FEADS_AGENT_TOKEN`; without a
token nothing is written and no other behaviour changes. The writes go over Feads' MCP
surface (`comment` and `update`), because its REST API exposes no board mutation other
than flares. A Feads deployment that predates the binding parameters simply rejects that
call, which is warned about once and changes nothing else; a binding that keeps being
rejected is retried a few times per session and then dropped.

## Scope

Only the main session emits. A subagent's turn ending is not a hand-back to a human:
nobody reads its card, and letting one assert `awaiting-human` would block the parent's
epic on a question the human never sees. The parent session owns the record exactly as it
owns the feed row.
