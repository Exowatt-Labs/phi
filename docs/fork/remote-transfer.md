# Remote: transfer, queued messages and command usage

Three phi remote features for the phi iPhone app, all in the hub and the session's `remote`
extension (`packages/coding-agent/src/remote/hub/`, `src/extensions/remote/`). Wire details:
[remote-protocol.md](https://github.com/Exowatt-Labs/phi/blob/main/packages/coding-agent/docs/remote-protocol.md) sections "Queued
messages", "Command usage" and "Transfer". Hubs advertise them as `welcome.host.features`
`"queue"`, `"commandsUsage"` and `"transfer"` (phi 1.4.0-exo.21+).

## Transfer a session to another computer

From the phone: pick a session, "Move to…", pick a computer. The hub on this machine:

1. **prepare** — finds the session's transcript and the device in `db device --json`.
2. **sync** — `db sync --device <alias> --wake --plain` (the `phi-sessions` profile carries
   `~/.pi/agent/sessions`). Its output lines stream to the phone.
3. **verify** — over ssh, checks the copy has the same size and sha256 as here, and finds the working
   folder there (same path, else the same path under `$HOME`, else `$HOME`). Behind or missing: one
   more sync. Newer there or diverged: stops and overwrites nothing.
4. The phone resumes the session on the target computer's hub (it must be paired), then tells this
   hub to **finish**: the session here is closed (a terminal session exits as `/quit` does) and the
   history shows "moved to <device>".

Cancel at any point leaves the session here untouched. While a transfer is in flight the session
refuses new prompts (`busy`). An unfinished, verified transfer expires after 15 minutes.

It is the hub-native version of the `farce/transfer-to-devbox` extension's `/transfer`, minus the
terminal hand-off (the phone does the resume).

### Requirements on this computer

- `db` (Exowatt devbox CLI) 0.6.8 or newer on `PATH` (or in `~/.local/bin`, `/opt/homebrew/bin`,
  `/usr/local/bin`), with the target in `db device` and a `phi-sessions` sync profile.
- `ssh` to the device's `host` without a prompt. Connection failures are retried at 5 s and 10 s,
  then `devbox doctor --fix` runs once.
- The target runs phi remote 1.4.0-exo.21+ (`phi remote install`) and is paired with the phone, so
  the phone can resume it there. The target's hub id (`~/.pi/agent/remote/hub-id`) is returned so the
  app can pick the right hub.

Moved sessions are remembered in `~/.pi/agent/remote/transfers.json` (cleared when the session runs
here again).

## Queued messages and Send now

A prompt sent while the agent works is queued by phi. The phone now sees that queue live
(`SessionSummary.queue` / `LiveState.queue`, including messages typed in the terminal), gets
`{queued: true, queueId}` back for its own prompt (matched by `clientId`), and can:

- **Send now** (`session.sendNow`): the terminal's Ctrl+Enter — abort the run and send every queued
  message as one prompt.
- **Remove** one (`session.unqueue`).

The session emits the delivered user message (naming the `queueIds` it carried) before the shorter
queue, so the app never shows a message twice or loses it in between. Core support is one extension
event (`queue_update`) and two optional context actions (`getQueuedMessages`, `clearQueue`); queue
ids are assigned by the remote extension (`src/extensions/remote/queue.ts`).

## Command usage

`commands.usage` counts slash commands and skills invoked in this machine's stored sessions over
the last 60 days (`/name`, `/skill:name`, expanded `<skill name="…">` blocks), so the app orders its
quick actions by real use. Built from the hub's session history index; cached 10 minutes.
