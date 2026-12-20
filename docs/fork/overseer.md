# Overseer: sessions that manage sessions

A `subagent` run is short-lived: one task, one result, gone. Long workstreams need more:
their own context and subagent waves, a session the user can look at and talk to (from the
phi remote app and the threads board), and a way to survive the manager's compaction or
restart. The **overseer** feature lets the
phi session you are talking to (the **overseer**) start other full phi sessions
(**threads**) with a pinned model, thinking level and subagent model policy, then manage
them: list, monitor, read, talk to, answer their questions, abort, re-model (including fast
mode), close, resume and adopt. Threads run headless by default; tmux only when the caller asks
for it. Threads report back with `report_to_overseer` and never reach the user directly. The `/overseer` skill holds the operating
discipline; this page is the reference. For short tasks see [Subagents and
watchdog](subagents.md); for messaging between independent sessions see [Agent
messaging](agent-messaging.md).

## Architecture

```text
overseer session                       phi remote hub (login service)          threads
┌──────────────────────┐   hub.sock    ┌──────────────────────────────┐        ┌───────────────┐
│ overseer extension   │──ctl frames──▶│ handleCtl: sessions.list,    │◀─reg──▶│ phi session   │
│  tool `overseer`     │◀─ctl.reply────│ session.spawn/prompt/abort/  │        │ headless      │
│  monitor (15 s poll) │               │ setModel/close/snapshot/...  │        │ (or tmux)     │
│  registry file       │               └──────────────────────────────┘        └──────┬────────┘
│  /threads            │◀──────────── agent mail: report_to_overseer ─────────────────┘
└──────────────────────┘
```

- **Control plane.** The [phi remote hub](https://github.com/Exowatt-Labs/phi/blob/main/packages/coding-agent/docs/remote.md)
  already registers every phi session on the machine (interactive and headless) and
  proxies prompt, abort, model, thinking, snapshot and history to them for the phone. The
  overseer uses the same paths through local **ctl** frames on
  `~/.pi/agent/remote/hub.sock` (`PI_REMOTE_DIR` overrides the directory). Reads share one
  connection (re-opened once if it dropped); every change runs on its own connection and is
  never retried. If no hub is running, a tool action starts it the way `/remote` does and
  connects once more; `list` without `all`, `/threads` and the monitor never start a hub.
  A hub older than this phi answers the session ops with `unknown control op`: restart it.
- **Manager side.** A built-in, hidden extension
  (`packages/coding-agent/src/extensions/overseer/`) registers the `overseer` tool, the
  monitor, the registry and the `/threads` command. It is off in subagent children
  (`PI_SUBAGENT_ID` set) and when `PHI_OVERSEER=0`.
- **Thread side.** The same extension, in a session started with
  `PHI_OVERSEER_SESSION_ID`, adds an `overseer_thread` system-prompt section (it is thread
  `<thread>` of overseer `<name>`; messages headed `[overseer …]` come from the overseer
  acting for the user; report with `report_to_overseer`; it never reaches the user directly,
  so it asks the overseer with `report_to_overseer`, not the `questionnaire` tool; do not stop
  to wait unless blocked; its final reply also reaches the overseer; the subagent policy if one
  is set)
  and registers `report_to_overseer`. The session's remote bridge fills
  `SessionSummary.overseer` from the env, so the hub and the overseer can tell which
  sessions belong to whom.
- **Threads never reach the user.** Only top-level sessions (plain sessions and overseers) do.
  The hub sends no push for a thread at any depth (a session whose `summary.overseer.sessionId`
  names another session) nor for a subagent; a thread's question goes to its overseer as a
  `question` event (see [Thread questions](#thread-questions)). The user still sees every thread
  on the phone and the threads board, and its work reaches them through the overseer.

## The `overseer` tool

One tool, selected by `action`. `target` is a thread name (case-insensitive), a session ID,
or a unique ID prefix. `send`, `abort`, `model`, `close`, `resume`, `watch` and `answer` resolve only
threads in this overseer's registry (spawned or adopted; `resume` also closed ones);
`read` falls back to any live hub session.

| Action | Parameters | Does |
|---|---|---|
| `spawn` | `name`, `prompt`, `cwd?`, `model?`, `thinking?`, `fast?`, `backend?`, `subagentModels?`, `appendSystemPrompt?`, `watch?` | Start a thread; returns its record |
| `list` | `all?` | This overseer's threads; `all` lists every hub session (subagents excluded) |
| `read` | `target`, `limit?` (20, 1–200) | Compact transcript tail (live snapshot; the stored transcript when not live) |
| `send` | `target`, `message`, `mode?` | Prompt the thread (refused for an exited thread: resume it) |
| `abort` | `target` | Abort the current turn |
| `model` | `target`, `model?`, `thinking?`, `fast?` (at least one) | Switch model, thinking level and/or fast mode, from the next turn |
| `close` | `target` | End a session owned by this overseer and its known tmux session; otherwise abort if working and stop watching |
| `resume` | `target`, `prompt?` | Resume a closed or exited thread, always headless, with its env and fast mode |
| `adopt` | `target`, `name?`, `watch?` | Monitor a live hub session not in the registry |
| `watch` | `target?` (default `"all"`), `watch?` | Change monitoring for one or all threads; without `watch`, show it |
| `answer` | `target`, `questionId`, `answers?` or `cancel?` | Answer or cancel a question the thread waits on (see [Thread questions](#thread-questions)) |

`spawn` details:

- `name`: 1–64 characters, no control characters, not starting with `-`, not `all`, unique
  (case-insensitive) among this overseer's unclosed threads. It becomes `--name`, the base
  of the tmux session name, and `PHI_OVERSEER_THREAD`.
- `prompt` is required, at most 256 KiB.
- `cwd` defaults to the overseer's cwd; `~` and relative paths are accepted; it must exist.
- `model` is `provider/id` or `provider/id:thinking` (a bare id works when exactly one
  provider has it), checked against the overseer's model registry. `thinking` overrides a
  `:level` suffix. Without `model` the thread gets the overseer's model and thinking level.
  Both are pinned with `--model` / `--thinking` on the thread's command line.
- `fast`: `true` starts the thread in fast mode (see [Fast mode](#fast-mode)).
- `backend`: `auto` (default, the same as `headless`), `headless` or `tmux` (see below).
- `subagentModels`: `{ default?: string, allow?: string[] }`, passed as
  `PHI_SUBAGENT_MODEL_DEFAULT` / `PHI_SUBAGENT_MODEL_ALLOW` (joined with commas). The
  default must be a known model; patterns cannot contain spaces or commas.
- `appendSystemPrompt`: passed as `--append-system-prompt` (tmux: written to a 0600 file
  whose path is passed).
- `watch`: `{ onIdle?: boolean = true, stallMinutes?: number = 15, heartbeatMinutes?: number = 0 }`
  (minutes ≥ 0; 0 turns that check off).

```json
{"action":"spawn","name":"api-filters","cwd":"/home/me/work/api-filters",
 "model":"anthropic/claude-opus-5-5:high",
 "subagentModels":{"default":"exowatt/luna:max","allow":["exowatt/luna:max","anthropic/claude-sonnet-5:medium"]},
 "watch":{"onIdle":true,"stallMinutes":15},
 "prompt":"Add filter params to GET /items. Done when `npm test -- items` passes."}
```

`list` prints one row per unclosed thread: name, short ID (one length per board: the shortest
prefix of at least 8 characters that keeps every ID on the board unique), backend (`*` = adopted), status
(working/idle), health (`ok`, `starting`, `stalled`, `error`, `exited`, `missing`), model
and thinking (`↯ fast` after it when the thread is in fast mode), cost, context %, age and
time since last activity, then a line with the
current tool, the last error or the last reply. Closed threads are counted, not shown.

### Sending

A message that starts with `/` (after leading whitespace) goes raw over ctl
`session.prompt`, so slash commands work exactly as from the phone: `/compact
[instructions]`, `/model`, `/thinking`, `/name`, extension commands, `/skill:<name> args`
and prompt templates. Built-ins that need a terminal are refused. Avoid `/new`: it replaces
the thread's session and its ID.

Any other message gets a first line
`[overseer <overseer name> (<first 8 chars of its session ID>)]` and goes over the agent
channel, ctl `session.message` (`from` = `overseer <name> (<8 chars>)`): the thread's model
gets it as a hidden custom message, never as its user's prompt. Someone watching the thread in
its terminal or on the phone does not see it in the chat or the message queue, and it does not
trigger Send now. A hub or thread older than the agent channel answers `unknown control op` /
`unknown op`; nothing was delivered, so `send` retries once with `session.prompt`. A current
thread behind an older hub still takes that framed prompt over its agent channel; only an older
thread shows it as a user message, as before. Any other error is reported as is.

`mode` is `auto` (default), `steer` (after the current tool call or response; an idle thread
starts a turn) or `followUp` (after the current turn). Over the agent channel `auto` is
`steer`; it waits behind anything the thread's user queued. The reply arrives as an `idle`
event.

### Closing

`close` checks the live session's `summary.overseer.sessionId`. Only when it equals this
overseer's ID does `close` end the session, headless or interactive: it aborts a working
turn, sends ctl `session.close` with that ID, waits up to 5 s for the session to leave the
hub, then kills its known tmux session (`tmux -L phi-overseer kill-session -t =<session>`; a
tmux session that already ended with its phi counts as closed). For every other live session
(adopted, phone-started or another overseer's), it only aborts a working turn and stops
watching; it never ends that session or closes its terminal. Its record stays in the
registry as `closed`, its launch files are deleted and the record drops its `launcher` and
`tmuxSession` fields (a tmux session that could not be killed is kept); `resume` can bring it
back once it is no longer live.

### Fast mode

`fast: true` on `spawn` starts the thread with the fast service tier (Anthropic fast mode,
OpenAI fast tier; phi's `/fast` and `--service-tier fast`): headless threads through
`serviceTier: "fast"` in ctl `session.spawn`, tmux threads with `--service-tier fast` in the
launcher. `model {target, fast}` turns it on (`true`) or off (`false`) for a live thread with
ctl `session.setServiceTier` (`tier: "fast"` or `"default"`), after any model or thinking
switch in the same call, since whether fast mode exists depends on the model in effect. The
reply (`{ serviceTier, fastSupported }`) sets the record's `fast`; `resume` asks for the tier
again (`serviceTier` on ctl `session.resume`). A model without a fast tier fails with the
hub's error text. A hub older than phi 1.4.0-exo.49 answers `unknown control op`: the tool
says so and asks for a restart with `phi remote install`; a thread running an older phi is
closed and resumed first. `list`, the board and `/threads` show `↯ fast` when the live
`SessionSummary.fast` says so, and from the record only while the thread is not live (fast mode
turned off from the phone leaves the record saying fast). The phone's threads board
(`overseer.board`) follows the same rule.

Fast mode costs more: Anthropic bills fast output at a premium. Use it when the user asks for
speed, and turn it off again when that work is done. Which models have a fast tier and what it
costs: [Service tiers](service-tiers.md).

## Backends

| Backend | How the thread runs |
|---|---|
| `headless` | Hub ctl `session.spawn`: a `phi --mode rpc` child of the hub, env filtered by the allowlist. The user sees it and talks to it from the phi remote app and the threads board (`list`, `/threads`). |
| `tmux` | Only when asked for by name: a detached tmux session `phi-<name>` in `cwd`, on the overseer's **private** tmux server `tmux -L phi-overseer` (never the server of the terminal the overseer runs in). |
| `auto` | The default: `headless`, always. Nothing on the machine (a terminal app, its CLI on `PATH`, `tmux` on `PATH`, the client phi runs in) makes it pick anything else. |

An explicit `tmux` requires `tmux` on `PATH`. For `tmux` the overseer pre-generates the
thread's session ID and writes a launcher script, `<agentDir>/overseer/launch/<sessionId>.sh`
(mode 0700; prompt in `<sessionId>.prompt`, 0600). It `cd`s to `cwd`, unsets the overseer's
session metadata (`PI_PROVIDER`, `PI_MODEL`, `PI_REASONING_LEVEL`, `PI_TUI_MODE`,
`PHI_REMOTE`, `PHI_REMOTE_SPAWN_ID`, `PHI_REMOTE_SERVICE`, `PI_SESSION_*`,
`PI_SUBAGENT_*`, `PHI_OVERSEER_*`, `PHI_SUBAGENT_MODEL_*`), exports the thread env and
these `CARRIED_ENV_KEYS` when set: `PI_REMOTE_DIR`, `PHI_CODING_AGENT_DIR`,
`PI_CODING_AGENT_DIR`, `PHI_CODING_AGENT_SESSION_DIR`,
`PI_CODING_AGENT_SESSION_DIR`. Relative paths resolve to absolute paths against the
overseer's process cwd, so the thread reaches the same hub, agent mail and session
directory. It always exports `PI_TUI_MODE=1` (after unsetting the overseer's value): tmux
threads run phi's own terminal UI, which a human reads, whether or not the overseer is a
terminal session. Headless threads never get it (the hub's env allowlist drops it). It `exec`s
the same phi invocation as the overseer with `--session-id <id> --model … --thinking …
[--service-tier fast] --name <name>` and `-- "$(cat <prompt file>)"`. The prompt text is
therefore in phi's argv (visible in `ps`): phi has no prompt-file input that gives the same
first user message (`@file` wraps the text in `<file name=…>` tags, and piped stdin switches
phi to print mode). Then:

```sh
tmux -L phi-overseer new-session -d -s phi-<name> -c <cwd> "sh <launcher>"   # TMUX/TMUX_PANE unset
# the name keeps [A-Za-z0-9_-] (40 chars); a duplicate is retried as phi-<name>-<last 6 of id>
```

tmux threads always run on the private server `phi-overseer`, never on the server `TMUX` points
at. Inside a devbox shell, `TMUX` is the devbox's own tmux server (`devbox-<hash>`): threads put
there showed up as that box's tmux sessions next to the user's shells. On the private server they
are threads only: the phone app, `list` and `phi remote status` show them, `db shell ls` and the
user's `tmux ls` do not. Attach with `tmux -L phi-overseer attach -t =phi-<name>` (the spawn
result prints it); list them with `tmux -L phi-overseer ls`. The record keeps the server in
`tmuxSocket` (`phi-overseer`, or the socket path a re-adopted thread reports in
`summary.tmux.socket`); a record from before the private server has no `tmuxSocket` and is
still closed on the server `TMUX`/the default resolves to. The remote-overseer `ro` CLI puts its
devbox threads on the same private server (sessions `ro-<name>`).

For tmux, the overseer records the thread, then waits up to 60 s for the session ID to
register with the hub (a tmux session that disappears first fails the spawn as "exited before
registering"). On timeout the record is kept and the error names the inspect command; a
late registration is picked up by the monitor. A ctl `session.spawn` (headless) replies
only after the child registers, fails or times out (the overseer waits up to 90 s), with
`{ sessionId, cwd, pid }`.

## Monitor and `overseer_event`

While the overseer has unclosed threads, it polls ctl `sessions.list` every 15 s (one local
socket call). At `session_start`, a session with history also re-matches once, even if its
registry is empty; a brand-new session never contacts or starts the hub. Each poll tracks
thread transitions:

| Event | When |
|---|---|
| `question` | the thread waits on a new question (`summary.questions`); once per question, whatever `watch` says; only for sessions whose `summary.overseer.sessionId` is this overseer's |
| `idle` | working → idle, or a turn that started and ended between polls; with the last reply (≤ 1,500 chars); only when `watch.onIdle`; not for an idle the overseer caused (`abort`, `close`) |
| `error` | the thread's `lastError` appears (the last turn ended in an error); once per distinct error; not for a turn the overseer aborted or closed |
| `stalled` | still working and `lastActivityAt` has not moved for `stallMinutes`; once per stall; not while it waits on a question |
| `exited` | a thread that registered before left the hub and its process (pid) is gone |
| `heartbeat` | a board digest every `heartbeatMinutes` (smallest across threads; opt-in) while any thread is working |

Events within ~3 s are coalesced into **one** custom message (`customType:
"overseer_event"`, `display: false`, delivered as a follow-up with `triggerTurn: true`, or as a
steer when it holds a question; the latest event per thread and kind wins, and every question
gets its own), so the overseer can end its turn and be woken when
something needs it. It is agent-channel traffic: the overseer's model reads it, the overseer's
user does not see it in the chat or on the phone (the board widget and `/threads` show thread
state). Its content:

```text
[overseer] 2 thread updates
── api-filters · error · the last turn ended in an error (anthropic/claude-opus-5-5:high)
<error text>
── docs · idle · turn finished · exowatt/luna:max · $0.42
<last reply>
Reply with overseer {action:"send", target:"<thread>", message}; inspect with overseer {action:"read", target:"<thread>"}. These are thread reports, not user messages.
```

The model in an `idle` or `error` line is the one the turn started on (recorded when the
monitor first sees the turn working, or when `model` switches a working thread), so a switch
mid-turn does not relabel it. For a turn that started and ended between two polls on a model
that has changed since, the line shows the model ID stored on its reply, without a thinking
level.

Updates sort `question`, `error`, `stalled`, `exited`, `idle`; a heartbeat adds `── heartbeat · N
threads (M working)` and the board (alone, the first line is `[overseer] heartbeat · …`).
With a UI, the footer shows a status such as `threads 2 working · 1 idle` (or `threads N ·
hub offline`); `/threads` prints the board, in the terminal and, as a `threads` note, on the phone
and in ctl snapshots. In phi's own terminal UI the monitor also feeds the live board below.

### Thread questions

A thread can wait on a question: the `questionnaire` tool's form, or an extension's select /
confirm / input dialog. The hub sends no push for it; the overseer answers it. The monitor sees
it in the thread's `summary.questions` and raises one `question` event per new question, whatever
`watch` says, so the batch is a steer (the overseer sees it after its current step). The record
keeps the reported ones (`notifiedQuestions`, `<id>@<askedAt>`), so a restarted overseer does not
repeat them. The event shows the title, each question with its options (labels quoted exactly),
what it takes, and the exact call:

```text
[overseer] 1 thread update
── api · question · k3 · select
asked 12s ago
[Choose] Which branch?
   - "main"
   - "dev"
   (pick exactly one label)
Answer: overseer {action:"answer", target:"api", questionId:"k3", answers:[{selected:["main"]}]}. Cancel: overseer {action:"answer", target:"api", questionId:"k3", cancel:true}.
A thread question waits for you, not the user: answer it with the answer call above (the thread continues at once), or cancel it. Ask your user only when the decision is really theirs.
Reply with overseer {action:"send", target:"<thread>", message}; inspect with overseer {action:"read", target:"<thread>"}. These are thread reports, not user messages.
```

`answer {target, questionId, answers}` sends ctl `session.answer`, as the phone answers.
`answers` has one entry per question, in order: `{selected: ["<label>"]}` and/or
`{other: "<text>"}`; `{}` skips one. `select` and `confirm` take exactly one label (`Yes` or
`No` for confirm), `input` takes `{other}`. `cancel: true` closes it like Esc in the thread's
terminal. The overseer first checks that the question still waits (`Waiting now: ...` otherwise);
the thread rejects an answer it could not have given in its terminal, and the tool passes that
error on. A hub older than this phi answers `unknown control op: session.answer`: restart it
with `phi remote install`.

Only tmux, adopted and other interactive threads show dialogs. A headless thread cancels every
dialog at once (its hub answers `extension_ui_request` with a cancel) and is not offered the
`questionnaire` tool, so it asks with `report_to_overseer` (kind `question`), which the overseer
answers with `send`. Questions of an adopted session that is not this overseer's thread stay
with that session's own user (or overseer).

## Terminal UI: threads board and thread banner

Both widgets appear whenever phi runs its own interactive terminal UI (the extension context has
`mode === "tui"` and `hasUI`), with or without `PI_TUI_MODE`. RPC mode (an app's embedded chat, the
phone, headless threads), print and JSON modes get neither; they keep the footer
status and `/threads` exactly as described above. Code: `tui-board.ts` (pure, width-aware lines)
and `tui.ts` (gating and widgets).

**Overseer board** (widget `overseer`, above the editor), shown while the overseer has unclosed
threads and removed when it has none. It always sits above the **waiting on** and subagents boards
(only `/loop` goes higher); the stack order is pinned, never by recent activity:

```text
◉ overseeing 3 threads · 1 working · 2 idle · 1 error · $1.74 · /threads
  ⠸ api-filters  working  ok        anthropic/claude-opus-5-5:high · ↯ fast · ctx 38% · quiet 4s
    ⚒ bash npm test -- items                                           headless · 0190f3a2 · age 12m
  ○ docs         idle     ok        exowatt/luna:max · ctx 21% · $0.42 · quiet 3m
    last Docs updated: added the filters section and regenerated the API…  tmux · 0190f3b7 · age 47m
  ✗ lint-sweep   idle     error     anthropic/claude-sonnet-5:medium · ctx 7% · $0.08 · quiet 9m
    error: 429 rate limited by provider; retry after 30s            headless* · 0190f41c · age 1h35m
```

- The header counts threads by status and problem (`error`, `stalled`, `exited`, `missing`),
  the total cost, and `hub offline · last known` when the last poll failed. Its marker is red
  with an error or exited thread, yellow with a stalled or missing one (or the hub offline),
  accent while any thread works, green otherwise.
- Up to three threads get two lines: glyph, name, status, health (`ok` green, `starting` dim,
  `stalled`/`missing` yellow, `error`/`exited` red), model and thinking, `↯ fast` (yellow) in fast
  mode, context, cost, running
  subagents (when there is room) and time since the last activity; then the current tool, the
  last error or the last reply, with `backend · id · age` on the right (`*` = adopted). A working, healthy thread's glyph is the
  subagent dashboard's spinner; idle is `○`, error `✗`, exited `⊘`, stalled `!`, missing `?`,
  starting `◌`.
- From four threads on, each gets one compact line (status and health merged, then the note in
  the room left). Past six, the board shows the five that need attention most (error, stalled,
  exited, missing, working, starting, idle), in registry order, then `… +K more (…) · /threads`.
- Lines never exceed the terminal width: the least important fields go first (running
  subagents, then cost), then the model loses its provider prefix, then context and quiet time
  go (`↯ fast` outlasts them), and what is left is cut with `…`. The note on line two takes the whole line when sharing
  it with `backend · id · age` would cut it short. Below 72 columns status and health share one
  column.
- Data comes from the monitor's `sessions.list` poll (every 15 s) and from registry changes; the
  board adds no hub traffic. It re-renders locally every 250 ms while a thread works (spinner,
  quiet clock) and once a second otherwise.

**Remote threads (`ro`).** Threads that `ro` (the `/remote-overseer` skill, hub
`farce/remote-overseer` v3+) runs on another machine for this session appear on the same board,
footer and `/threads` (and in the tool's `list`, in a separate "Remote threads" table). phi does not
manage them; `ro read|send|close <name>` does. Once any thread on the board is remote, every row
gets a location column and the header says where the threads run:

```text
◉ overseeing 2 threads · 1 local · 1 on aws · 2 working · $9.53 · /threads
  ⠸ api-filters    local  working  ok        anthropic/claude-opus-5-5:high · ctx 38% · $1.24 · quiet 4s
    ⚒ bash npm test -- items                                           headless · 0190f3a2 · age 12m
  ⠼ identity-core  ⇄ aws  working  ok        anthropic/claude-opus-5-5:xhigh · ctx 35% · $8.29 · quiet 9s
    ⚒ bash cargo test -p identity-core                             farce@devbox · 01a1eabb · age 30m
```

- `local` (dim) is this machine; `⇄ <device>` (blue) is a `db device` alias (`aws` = the devbox,
  `macmini`). Line two shows the device's ssh target instead of the backend. Local threads come
  first, then remote ones in `ro`'s order. A board with no remote thread looks exactly as above.
- The header warns `aws unreachable · last poll 20s ago` when `ro`'s last poll of the device failed,
  and `aws stale · last poll 4m ago` when nothing polled it for three poll intervals (at least 90 s;
  usually `ro`'s watcher is not running: `ro watch start`). Rows keep their last-known state.
- The footer adds the remote threads per device: `threads 1 working · aws 1 working`.
- Data: `ro`'s registry `<agentDir>/remote-overseer/<session id>.json` and the live feed its
  watcher writes every poll (15 s), `<session id>.live.json`:
  `{ version: 1, updatedAt, pollSeconds, devices: { <device>: { dest, polledAt, ok, error? } },
  sessions: { <id>: SessionSummary } }`. phi stats both files every 3 s (only sessions with a UI)
  and re-reads them when they change; it never contacts the device. Without the live feed (an
  older `ro`) the rows show the registry's last-known status, dated by the registry's mtime, so
  an abandoned registry (its session's watcher long gone) reads `stale`. Code: `remote-threads.ts`.

**Thread banner** (widget `overseer-thread`, below the editor), in a session started with
`PHI_OVERSEER_SESSION_ID`:

```text
◇ overseen by exowatt (0190aaaa) · thread api-filters · subagents exowatt/luna:max · last message 14:32
```

It is built from the environment alone (`PHI_OVERSEER_NAME`, the first 8 characters of
`PHI_OVERSEER_SESSION_ID`, `PHI_OVERSEER_THREAD` or the session name,
`PHI_SUBAGENT_MODEL_DEFAULT` and `PHI_SUBAGENT_MODEL_ALLOW`), so it works on another host with no
overseer reachable. `last message` is the local time of the newest user message headed
`[overseer …]` (scanned once from the session branch at start, then updated as messages arrive).
On a narrow terminal the allowlist, then the time go, the subagent default loses its provider
prefix and then goes, then the overseer ID, before the line is cut.

## Registry

Threads are recorded in `<agentDir>/overseer/<overseerSessionId>.json` (normally
`~/.pi/agent/overseer/`; file 0600, directory 0700, written atomically). On
`session_start` the overseer restores it and, if this session has history, does one
non-starting `sessions.list` re-match (an immediate monitor poll if threads are already
recorded). A brand-new session never touches or starts the hub. The default `list` and
`/threads` also re-match against a fresh `sessions.list`, adding back live sessions whose
`summary.overseer.sessionId` names this overseer even if the registry file was lost. A
new overseer session (different ID) does not inherit an old registry: `adopt` the sessions
it should watch.

## Thread environment

| Variable | Meaning |
|---|---|
| `PHI_OVERSEER_SESSION_ID` | The overseer's phi session ID |
| `PHI_OVERSEER_NAME` | The overseer's display name (session name or cwd basename) |
| `PHI_OVERSEER_THREAD` | This thread's name as given at spawn |
| `PHI_SUBAGENT_MODEL_DEFAULT` | Model for `subagent` tasks that name none, e.g. `exowatt/luna:max` |
| `PHI_SUBAGENT_MODEL_ALLOW` | Comma-separated subagent model patterns; empty or unset = `subagents.models.allow` from settings applies |
| `PHI_NO_OPTMEM` | `1` when the overseer is OptMem read-only ([`/no-optmem`](../no-optmem.md)): the thread is read-only too |
| `PI_TUI_MODE` | `1` in tmux threads (set by the launcher). The threads board and thread banner no longer need it: any interactive phi terminal shows them |

The hub's ctl `session.spawn` and `session.resume` pass only keys in `THREAD_ENV_KEYS`
(the three `PHI_OVERSEER_*` names and `PHI_NO_OPTMEM`) or starting with a `THREAD_ENV_PREFIXES` prefix (`PHI_OVERSEER_`, `PHI_SUBAGENT_MODEL_`),
values ≤ 4,096 characters; everything else is dropped.

## Subagent model pinning

A thread's `subagent` tool follows the policy in `PHI_SUBAGENT_MODEL_*`: tasks without a
model (directly or through their agent) use the default, and with a non-empty allowlist a
`subagent` call in which any task's effective model does not match a pattern is refused
whole. Patterns: `provider/id`, `provider/id:level`, `provider/id:l1|l2`, `*` globs, and
slash-less `id[:level]` for any provider. Subagent children never get the `subagent` tool,
so there are no nested subagent calls. The env pin binds the thread process itself (and
any phi process started with that env), not children recursively. The env is fixed for
the thread's process; `model` changes only the thread's own model; `resume` re-applies
the recorded policy. See
[Pinning subagent models](subagents.md#pinning-subagent-models).

## Reporting back: `report_to_overseer`

```json
{"message":"Two schemas exist; implementing v2 unless told otherwise.","kind":"question"}
```

`kind` is `question`, `blocker`, `progress` or `done`; `message` is at most 8,192
characters. The report travels by [agent mail](agent-messaging.md#cross-thread-agent-mail)
to the (oldest) live member whose session ID is the overseer's, framed `[thread <name> ·
<kind>] …`. It is sent from the thread's own agent-mail member, or, when the thread has
none, from a temporary member (same session ID, name and cwd) started for the send and
closed after it. The envelope carries a marker `thread: {name, kind}`, so the overseer's
agent-mail note ends with `Reply with overseer {"action":"send","target":"<thread>","message":"..."}`
instead of an `agent_message` hint to that (possibly temporary) member. The receipt says `delivered` (overseer busy: seen after its current step;
idle: starts its turn) or `Overseer not reachable (<reason>); your final reply will reach
it when you go idle.` The overseer needs agent mail on. The thread does not wait for an
answer unless blocked; the overseer answers with `send`. This is how a thread asks: it never asks
the user, and a form or dialog it does open waits for the overseer's `answer`.

## `phi remote ctl`

Every ctl session op is also available from the shell, for scripts and for other
machines' hubs over ssh. `phi remote ctl '<json>'` (or `-` to read the JSON from stdin)
prints the reply `data` as JSON and exits 0; on failure it prints `{"code","message"}` on
stderr and exits 1 (`hub_offline` when no hub runs; `bad_request` for invalid JSON); a
missing or extra argument prints usage and exits 2. It waits 90 s for `session.spawn` and
`session.resume`, 15 s for other ops.

```sh
phi remote ctl '{"op":"sessions.list"}'
phi remote ctl '{"op":"session.spawn","cwd":"/home/me/repo","name":"lint","provider":"anthropic","modelId":"claude-opus-5-5","thinkingLevel":"high","env":{"PHI_SUBAGENT_MODEL_DEFAULT":"exowatt/luna:max"},"prompt":"Fix lint errors in src/."}'
phi remote ctl '{"op":"session.prompt","sessionId":"<id>","text":"/compact","mode":"auto"}'
phi remote ctl '{"op":"session.message","sessionId":"<id>","text":"status?","from":"build-bot"}'
phi remote ctl '{"op":"session.close","sessionId":"<id>"}'   # headless; interactive needs "overseer"
```

| Op | Arguments | Reply `data` |
|---|---|---|
| `sessions.list` | `subagents?` | `{ sessions: SessionSummary[] }` |
| `session.spawn` | `cwd`, `prompt?`, `provider?`, `modelId?`, `thinkingLevel?`, `name?`, `appendSystemPrompt?`, `env?`, `serviceTier?` | `{ sessionId, cwd, pid? }` |
| `session.prompt` | `sessionId`, `text`, `mode?` | `{}` once accepted; `/…` runs as a slash command |
| `session.message` | `sessionId`, `text`, `mode?` (`auto` = `steer`), `from?` | `{}` once accepted; hidden agent message, never a command |
| `session.abort` | `sessionId` | `{}` |
| `session.setModel` | `sessionId`, `provider`, `modelId` | `{}` |
| `session.setThinking` | `sessionId`, `level` | `{}` |
| `session.setServiceTier` | `sessionId`, `tier` (`fast` or `default`) | `{ serviceTier, fastSupported }` |
| `session.close` | `sessionId`, `overseer?` | `{}` |
| `session.answer` | `sessionId`, `questionId`, `answers?`, `cancel?` | `{}` once the thread took it; `not_found` when no longer pending |
| `session.snapshot` | `sessionId`, `limit?` | `{ items, hasMore, state, summary }` |
| `session.history` | `sessionId`, `before`, `limit?` | `{ items, hasMore }` (older live items) |
| `session.transcript` | `sessionId`, `before?`, `limit?` | `{ items, hasMore }` (stored, live or not) |
| `session.resume` | `sessionId`, `prompt?`, `provider?`, `modelId?`, `thinkingLevel?`, `env?`, `serviceTier?` | `{ sessionId, cwd, pid?, cwdFallback? }` |

Errors use the remote error codes (`not_found`, `bad_request`, `session_offline`,
`forbidden`, `internal`). `SessionSummary` gains additive fields: `overseer`
(`{ sessionId, name?, thread? }`), `lastError` (one line, ≤ 200 chars) and `fast` (`true` in
fast mode).

## Trust model

- `hub.sock` is mode 0600 in a 0700 directory: only the same OS user can send ctl frames.
  That is the whole authentication, as for `phi remote stop` or `pair`; no device token.
- ctl `session.spawn` requires an existing directory but skips the phone's allowed-roots
  check.
- Env passed to threads through the hub is allowlisted (above); the overseer cannot inject
  arbitrary env through the hub.
- An interactive session accepts a ctl close only from its own overseer. Any ctl client may
  close a headless session, as the phone may.
- `report_to_overseer` rides agent mail: same user, same agent directory, 0600 sockets.
- A message headed `[overseer …]` is followed by the thread as coming from the user's
  agent; that header is a convention, not an authentication boundary. Any process of the
  same user could send one.

## Limits and known gaps

- **Same machine only.** The tool and the monitor talk to the local hub. On other hosts use
  `ssh <host> phi remote ctl '<op>'` against that host's hub; those threads are not in the
  registry, are not monitored, and cannot `report_to_overseer` (agent mail is local). Their hub
  still sends no push for them (`ro` sets `PHI_OVERSEER_SESSION_ID`), but no `question` event
  reaches this overseer either: answer with `ssh <host> phi remote ctl` `session.answer`.
- `resume` brings a thread back **headless**, even if it started in tmux. It forgets the old
  tmux session name without killing it (the name may belong to a newer thread), removes launch
  files and clears the record's tmux/launcher fields.
- `/new` sent to a thread replaces its session; the overseer loses track of it.
- `stalled` means no activity timestamp change, not a hang: a long tool call
  (test suite, build) can trip it.
- The monitor only runs while the overseer session is alive; events during a gap are not
  replayed, but `list` shows the current state.
- A thread re-added from the hub keeps its launcher if the file is still on disk; an
  interactive one without tmux shows as `external`.
- A registry record of the retired terminal-tab backend (written by an older phi) loads as
  `external`: an interactive session the overseer still prompts, reads and closes through the
  hub (ctl `session.close` with its id), like an adopted one. Its tab handle is dropped.
- `/quit` over ctl is refused (`needs the phi terminal`); use `close` to end a thread.
- The tmux backend was live-tested on a Linux host (tmux 3.4): spawn, report, idle events, ctl
  control from another host over ssh, and close; since 1.4.0-exo.26 on the private
  `phi-overseer` server from inside a devbox shell (not listed by `db shell ls`).
- The subagent policy is fixed per thread process; changing it means close and spawn.
