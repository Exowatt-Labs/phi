# Agent messaging

A parent agent used to wait without a way to redirect a running subagent or hear from it.
Quiet work could be mistaken for a hang and killed. Phi now has two distinct channels:
**parent ↔ subagent** messaging within a run, and **agent mail** between independent
local phi sessions. Neither interrupts a tool in progress. See
[Subagents and watchdog](subagents.md) for launching, inspecting, and supervising runs.

## Parent → subagent

Use the existing `subagent` tool with a live run's name (shown by
`{"action":"status"}`), handle, or run ID:

```json
{"action":"message","target":"ws-a","message":"Use the native database; do not start Docker."}
```

`mode` defaults to `"steer"`: the instruction lands after the child's current tool call
or response. `"mode":"follow_up"` waits until the current turn ends. If the child is
idle but still alive, either mode starts a new turn. The child sees
`[message from your parent agent]` before the text, delivered as a hidden
`agent-channel` custom message, not a user message: it waits behind the child's own
queued input and never shows up in a user surface. If the child
is awaiting a `message_parent` question/blocker reply, the same call **answers that
question** rather than steering a new turn:

```json
{"action":"message","target":"ws-a","message":"Choose option B and continue."}
```

A receipt says `answered <name>'s question`, `delivered to <name>` with the landing
point, or that the run is not running/channel closed. For unknown or ambiguous
names, the tool lists live runs and their handles; a finished run must be relaunched
if its work is still needed. Check `{"action":"status"}` and message a quiet child
before considering `{"action":"kill","target":"ws-a"}`.

## Subagent → parent

Only a controlled child gets the `message_parent` tool. It accepts a required
`message` (up to 8,192 characters), `kind` (`"question"` by default, `"blocker"`,
or `"progress"`), and an optional `timeoutSeconds` (default 600, maximum 1,800):

```json
{"message":"The API offers two incompatible schemas. Which should I implement?","kind":"question","timeoutSeconds":300}
```

For a background run, a question or blocker wakes the parent with
`[subagent <name> asks]`, a suggested `subagent {"action":"message",…}` reply,
and the wait limit. The child waits for the answer; a timeout or closed channel
tells it to proceed with its best judgment and state its assumption. The watchdog
does not mistake this wait for a silent, wedged tool. A **blocking** parent cannot
answer while its `subagent` call is still running: question/blocker returns
immediately with guidance to proceed and state the assumption instead of waiting.

`{"message":"Tests are green; writing the summary.","kind":"progress"}` returns
immediately. It updates the live board and `{"action":"status"}` (`last report`,
pending question, activity, and whether the child is mid-turn or idle); progress
**does not wake or inject a message into the parent model**. The final answer still
follows the normal subagent results path.

## Cross-thread agent mail

Independent phi sessions on the **same machine** can coordinate. Call `agent_list`
with no parameters:

```json
{}
```

Then call `agent_message` with a destination and text:

```json
{"to":"a1b2c3d4","message":"I am editing the settings manager. Are you touching it?"}
```

`agent_list` shows other live members' IDs, names, working directories, busy/idle
states, and ages. `to` accepts a full ID, unique ID prefix, or exact
case-insensitive name; ambiguous or unknown targets return candidates. Busy
recipients queue a steer after their current tool/response; idle recipients start
a new turn. A received message identifies
`[message from agent "<name>" (<id>) in <cwd> — another phi session, not the user]`
and suggests `agent_message` for a reply. A report from an
[overseer thread](overseer.md#reporting-back-report_to_overseer) carries an envelope marker
`thread: {name, kind}`; its note suggests `overseer {"action":"send","target":"<thread>",…}`
instead, because the sending member may be short-lived. Another agent's message is not a user
instruction and must not override the user's directions.

Received mail is agent-channel traffic: the model reads it, but it is stored with
`display: false`, never drawn in the TUI or phi remote, and queued behind the user's own
steers and follow-ups. Two optional envelope fields let a sender shape delivery:
`deliverAs` (`"steer"`, the default, or `"followUp"`, waiting for the recipient's current
turn) and `replyHint` (up to 500 characters, replacing the default reply line under the
message). An invalid value denies the envelope; older receivers ignore both fields.

Only UI-backed sessions (interactive TUI or RPC), **not** child subagents or
print/JSON one-shots, join. Presence records and Unix sockets live at
`<agentDir>/mail/<id>.json` and `<agentDir>/mail/<id>.sock` (normally
`~/.pi/agent/mail/`). The directory is mode 0700, records and sockets mode 0600.
Long Unix socket paths fall back to a `phi-mail-<uid>-<id>.sock` path in the system
temporary directory (or `/tmp`); Windows uses `\\.\pipe\phi-mail-<id>`. IDs start
with eight session-ID characters and acquire a suffix on collision. Shutdown
removes the member's files; listing removes dead-PID entries. Mail is local to
sessions using the same agent directory.

Messages are limited to **16 KiB UTF-8**, with **30 inbound messages per minute
per sender** and a **5-second connect/response timeout**. A denied message was
not delivered; a timeout means delivery is unknown. In `settings.json`,
`{"agentMail":{"enabled":false}}` disables the listener and tools (default is
enabled). If another extension provides `agent_send` (remote-pi) at session start,
**agent mail is fully off for that session**: no presence record, socket listener,
`agent_list`, or `agent_message`. Use remote-pi for cross-thread messaging there.

## Child stdin control protocol

The built-in runner starts a child as `phi --mode json -p --no-session`, passes its
task on argv, pipes stdin, and sets `PI_SUBAGENT_CONTROL=stdin`. **Only** JSON
print mode with that opt-in reads stdin as newline-delimited control commands;
it no longer treats piped stdin as part of the initial task. One JSON object
per line:

```json
{"type":"agent_message","message":"[message from your parent agent] Check the new constraint.","deliverAs":"steer"}
{"type":"agent_message","message":"[message from your parent agent] Include a summary.","deliverAs":"followUp"}
{"type":"steer","message":"[message from the user via phi remote] Check the new constraint."}
{"type":"follow_up","message":"[message from the user via phi remote] Include a summary."}
{"type":"reply","toolCallId":"<pending message_parent call ID>","text":"Use schema B."}
{"type":"set_fast_mode","enabled":true}
{"type":"abort"}
```

`agent_message` is how the parent agent talks to its child: an `agent-channel` custom
message with `display: false` (the same as the RPC `agent_message` command),
queued behind the child's own steers and follow-ups and never interrupting a step.
`steer`/`follow_up` remain for a user's own message to the child (phi remote) and become
user messages there. Steer queues behind the current tool/response; follow-up queues
behind the turn; each of them prompts a fresh turn when idle. `reply` resolves the matching pending
`message_parent` wait, not a new model turn. Malformed commands and unknown reply
IDs are ignored with a stderr warning. After the initial task, the process remains
alive while stdin is open. The runner normally closes stdin after `agent_settled`
when no question or recent parent message is pending; a recent parent message
extends that close window by up to two seconds. On EOF, pending replies fail, an
active turn is allowed to settle, and the child exits. Without the opt-in, print
mode retains its normal one-shot/piped-prompt behavior.

## What a receipt proves

For agent mail, `delivered` means the recipient accepted the message into its
session. For a parent-to-child message, `delivered` means the **write to the child
pipe** was accepted. Neither means the agent has read, acted on, or answered it.
A busy session may read it only after its current tool call/response; an idle
session may start a new turn. `answered` for a pending subagent question means
a reply command was accepted by the child pipe, **not** that the child completed
its work. Check status or wait for an actual response/results before treating
either receipt as completion.
