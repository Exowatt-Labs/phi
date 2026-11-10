# Waiting on — show what the agent is waiting for

Agents often wait on things that are not agents: a GPU render, a long build, CI, a deploy, a PR review or merge,
a box booting, a person's Slack reply. Without a signal, a waiting thread looks dead.

**When to use it and when not:**

| Use `waiting_on` | Never use `waiting_on` |
|---|---|
| CI runs, builds, renders or jobs started in a shell or on another box | Subagents — the subagent board and result delivery cover them |
| Deploys, PR reviews and merges | Overseer threads — the threads board above the editor and `[overseer]` wake-ups cover them |
| A person's reply (Slack, email), a box booting | Other phi sessions or agent mail |

After spawning threads or background subagents the agent just ends its turn. A wait opened for them would replace
the threads board's live per-thread view with one generic row. The tool description and prompt guidelines (and the
overseer and subagent guidelines) state this rule explicitly.

The built-in `waiting` extension (`packages/coding-agent/src/extensions/waiting/`) gives every top-level session
a `waiting_on` tool and a live **waiting on** board above the editor (always between the overseer threads board
above it and the subagents board below it; the order is pinned, never by recent activity):

```
◷ waiting on 1 thing outside this agent · /waits
  ⠹ 4K renders on dodo-sim  ━━━━━━━━━━━──────── 58%  · 32m10s elapsed · since 1:14 PM EST · ETA 2:10 PM EST (24m05s) · ♡ 3m12s · frame 21/36
```

Each row shows what is awaited, how long it has been, when the wait started, and — when the agent knows them — a
progress bar and an ETA (turns into a warning once the ETA has passed). The footer chip carries the same summary.

## The tool

| action | what it does |
|---|---|
| `start` | Opens a wait. `what` (label) is required; `eta`, `progress`, `detail`, `heartbeatMinutes`, `check` are optional. Returns an id (`w1`, `w2`, …). |
| `update` | Changes `progress` (0–100), `eta`, `detail`, `heartbeatMinutes` or `check` of a wait (`id` or label). |
| `done` | Closes it: `status` `done` (default), `failed` or `cancelled`, optional one-line `result`. The row lingers a few seconds, then the board clears. |
| `list` | Lists open waits. |

`eta` accepts a duration (`45m`, `1h30m`, `in 20 min`, bare `15` = minutes), a clock time (`14:10`, `2:10 PM`, rolling to
tomorrow once passed) or ISO-8601.

## Heartbeats

With `heartbeatMinutes: N`, phi wakes the agent every N minutes with a `<waiting-heartbeat>` message that repeats the
wait's status and its `check` instruction (a command, a URL, "read the DM with Collin"). The agent re-checks and calls
`update` or `done`, so the board stays current without anyone asking.

- A heartbeat never interrupts a working turn: if the agent is busy it is delivered when the turn ends.
- Due waits are batched into one message.
- Runaway guard: after 6 heartbeats the agent never answered with an `update`/`done`, that wait's heartbeat pauses
  (the board shows `♡ paused`). Any update re-arms it.

## Persistence and other guards

- State is appended to the session as `waiting-on` custom entries, so open waits (and their heartbeats) come back after
  `/reload`, `/resume` or a restart.
- [Stall guard](stall-guard.md) treats an open wait like a running background job: a short "still waiting" stop is
  not nudged.
- Nested subagents do not get the tool (their parent owns the wait).

## Agents call it on their own

The tool's prompt guidelines tell every agent to open a wait the moment it starts waiting on something external, keep
it updated on every heartbeat, and close it as soon as the thing lands or stops mattering.

## On the phone (phi remote)

The board reaches the phi iPhone app too (since 1.4.0-exo.20). The extension publishes its store on the extension event
bus (`pi.events`, channel `phi:waits`, `WAITING_CHANNEL` in `state.ts`) when it loads (empty) and on every change —
start, update, done, a heartbeat fired, the linger prune, the restore at session start — never per clock tick. phi
remote turns it into `waits: WaitView[]` on the session summary and the live `state`, and the hub forwards it and
advertises `"waits"` in `welcome.host.features`. A session that supports it always sends `waits` (`[]` when nothing
is open); the app ticks the clocks itself. Heartbeats show in the phone transcript as a note
`Heartbeat · re-checking <labels>`, as in the TUI. Wire contract: `packages/coding-agent/docs/remote-protocol.md`,
"Waits".

## `/waits`

`/waits` lists open waits with their check instructions; `/waits cancel <id|label|all>` closes them.
