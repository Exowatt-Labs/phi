# phi remote — protocol v1 (contract)

Source of truth shared by the phi host side (`Exowatt-Labs/phi`, `phi remote`) and the
iOS app (`Exowatt-Labs/phi-remote`). Both sides build against this file. A change here
is a contract change: update this file in the same change and say so in the report.

Goal: Claude Code Remote Control, for phi. Every phi session on a machine is visible and
drivable from the phone: live transcript, send a prompt / steer, abort, switch model,
start a new session in a directory, and get a push when a session finishes.

## Topology

```
iPhone app ──WebSocket (JSON)──▶ phi remote hub (one per machine/user) ◀──unix socket── each phi session
            Tailscale / LAN       `phi remote serve`, port 7717            (built-in `remote` extension)
```

- **Hub**: `phi remote serve` — one long-running process per user per machine (installed as a
  launchd agent on macOS / systemd user unit on Linux by `phi remote install`). Owns the network
  listener, auth, device pairing, the session registry, spawning headless sessions, and APNs.
- **Session side**: a built-in phi extension loaded in every top-level session (interactive and
  `--mode rpc`; never in nested subagents). If the hub socket exists it connects (fail-open,
  reconnect with backoff, never blocks or slows the session), registers, streams events, and
  executes commands the hub forwards. Sessions never open network ports.
- The session↔hub local wire is internal to phi (not part of this contract).

### Files (`~/.pi/agent/remote/`, dir mode 0700)

| File | Mode | Content |
|---|---|---|
| `hub.sock` | 0600 | unix socket, sessions + local CLI control |
| `hub.json` | 0600 | `{ hubId, pid, port, binds: string[], startedAt, version }` |
| `devices.json` | 0600 | paired devices: `{ id, name, platform, tokenSha256, createdAt, lastSeenAt, push?: { apnsToken, env, bundleId } }[]` |
| `apns.json` | 0600 | optional: `{ teamId, keyId, keyPath, bundleId }` (keyPath → `.p8`, 0600) |
| `relay.json` | 0600 | Heliograph identity and settings (contract §2): `{ version, enabled, hubKey: { priv, pub }, hubSecret, phoneKey, person?, urls, urlsPinned? }` |
| `mail-seen.json` | 0600 | Heliograph mail ids handled in the last 7 days: `{ [id]: { state, detail?, at } }` |

`hubId` is a random stable id (created once, kept across restarts). Secrets never go in the
macOS keychain — files only.

## Network listener

- Port **7717** (`--port`). Default binds: `127.0.0.1` plus every local IPv4 in the Tailscale
  CGNAT range `100.64.0.0/10`. `--bind <addr>[,<addr>]` overrides (e.g. `0.0.0.0` for LAN).
- Plain `http`/`ws` (Tailscale's WireGuard encrypts the path). The app sets
  `NSAllowsArbitraryLoads`.
- `GET /v1/info` (no auth) → `{ "name": "<hostname>", "hubId": "...", "hubVersion": "...", "protocol": 1 }`.
- `POST /v1/pair` (no auth, JSON) `{ "code": "...", "deviceName": "Felipe's iPhone", "platform": "ios" }`
  → `200 { "deviceId": "...", "token": "...", "hubId": "...", "name": "<hostname>" }`;
  `401 { "error": "invalid_code" }`; `429` when rate-limited (5 attempts/min/IP).
  Codes: 8 chars Crockford base32 (no I/L/O/U), case-insensitive, single use, 10-minute TTL,
  minted only by a local user (`phi remote pair` or `/remote` in a session).
- Device token: 32 random bytes, base64url. Hub stores only its SHA-256. Revoking a device
  closes its sockets immediately.
- `GET /v1/ws` → WebSocket upgrade. **First frame must be `hello`** within 5 s, else close
  `4401`. Bad/revoked token → close `4401`. Protocol mismatch → close `4426`.
- Inbound frame cap 12 MiB (prompts may carry images). Hub sends WS pings every 10 s; a client
  missing 3 pongs is dropped. Clients may also send `ping`.

## Pairing QR / deep link

```
phiremote://pair?v=1&code=K7Q2M9XD&name=EXOMAC-FA&hubId=<id>&url=http%3A%2F%2F100.81.216.52%3A7717&url=http%3A%2F%2Fexomac-fa.tailnet.ts.net%3A7717
```

`url` repeats (try in order with `GET /v1/info`, first that answers with the same `hubId`
wins). The CLI prints the QR in the terminal plus the code and URLs for manual entry.

With the Heliograph relay on, the hub emits link **v2** instead (see
[Heliograph](#heliograph-relay-and-mailbox-addition)); the app accepts both.

## Frames (WebSocket text, one JSON object each)

Every frame has `t` (type). Requests carry a client-chosen `id` (string); the reply carries
`re: <id>`. Unsolicited hub frames have no `re`.

### Client → hub

| `t` | fields | reply |
|---|---|---|
| `hello` | `token`, `app: { version, build }`, `device?: { name }`, `features?: string[]` (see [Subagents](#subagents-v1-addition)) | `welcome` or close 4401 |
| `ping` | `id` | `pong` |
| `sessions.list` | `id` | `sessions` |
| `session.subscribe` | `id`, `sessionId`, `limit?` (default 120 items) | `session.snapshot`, then `session.event` stream |
| `session.unsubscribe` | `sessionId` | — |
| `session.history` | `id`, `sessionId`, `before` (item id), `limit?` | `session.history` |
| `session.prompt` | `id`, `sessionId`, `text`, `images?: { mimeType, data }[]` (base64), `mode?: "auto" \| "steer" \| "followUp"` | `ack` |
| `session.abort` | `id`, `sessionId` | `ack` |
| `models.list` | `id`, `sessionId` | `models` |
| `session.setModel` | `id`, `sessionId`, `provider`, `modelId` | `ack` |
| `session.setThinking` | `id`, `sessionId`, `level` | `ack` |
| `session.setServiceTier` | `id`, `sessionId`, `tier: "default" \| "fast"` (see [FORCA tabs, closable and fast mode](#forca-tabs-closable-and-fast-mode-v1-addition)) | `ack` with `serviceTier`, `fastSupported` |
| `commands.list` | `id`, `sessionId` (see [Slash commands](#slash-commands-v1-addition)) | `commands` |
| `cwds.recent` | `id` | `cwds` |
| `session.spawn` | `id`, `cwd`, `prompt?`, `provider?`, `modelId?`, `thinkingLevel?`, `serviceTier?` | `ack` with `sessionId` |
| `session.close` | `id`, `sessionId` (sessions with `closable`: headless ones and FORCA tabs the hub started) | `ack` |
| `sessions.past` | `id`, `limit?`, `cursor?`, `query?`, `cwd?` (see [Session history](#session-history-v1-addition)) | `sessions.past` |
| `session.transcript` | `id`, `sessionId`, `before?`, `limit?` (see [Session history](#session-history-v1-addition)) | `session.transcript` |
| `session.resume` | `id`, `sessionId`, `prompt?`, `provider?`, `modelId?`, `thinkingLevel?`, `serviceTier?` (see [Session history](#session-history-v1-addition)) | `ack` with `sessionId`, `cwd?`, `cwdFallback?` |
| `push.register` | `id`, `apnsToken`, `env: "sandbox" \| "production"`, `bundleId` | `ack` |
| `push.unregister` | `id` | `ack` |
| `focus` | `sessionId \| null` (what the app has on screen in the foreground; suppresses pushes for it) | — |
| `session.inline.input` | `id`, `sessionId`, `toolCallId`, `data?`, `cols?` + `rows?`, `refresh?` (see [Inline displays](#inline-displays-v1-addition)) | `ack` |
| `session.draft` | `id`, `sessionId`, `text`, `baseRev`, `clientRev` (see [Draft sync](#draft-sync-v1-addition)) | `ack` with `applied`, `draft` |

`mode: "auto"` (default): idle session → new prompt; working session → steer (delivered after the
current tool call, like pressing Enter while phi works). `followUp` queues it until the agent is done.

### Hub → client

| `t` | fields |
|---|---|
| `welcome` | `host: { name, hubId, hubVersion, protocol: 1, features?: string[], urls?: string[] }`, `deviceId`, `relay?` (`features`: see [Session history](#session-history-v1-addition); `relay`: see [Heliograph](#heliograph-relay-and-mailbox-addition)) |
| `pong` | `re` |
| `ack` | `re`, `ok: boolean`, `error?: { code, message }`, `sessionId?` |
| `error` | `re?`, `code`, `message` |
| `sessions` | `re`, `sessions: SessionSummary[]` |
| `session.upsert` | `session: SessionSummary` (pushed to every client on any change; throttled ≤ 2/s per session) |
| `session.remove` | `sessionId`, `replacedBy?` (see [Session replacement](#session-replacement-replacedby)) |
| `session.snapshot` | `re`, `sessionId`, `items: TranscriptItem[]` (oldest → newest), `hasMore`, `state: LiveState` |
| `session.history` | `re`, `sessionId`, `items`, `hasMore` |
| `session.event` | `sessionId`, `event: LiveEvent` |
| `models` | `re`, `models: { provider, id, name, reasoning: boolean, usage?, hidden? }[]`, `current?: { provider, id }`, `thinkingLevel?`, `thinkingLevels: string[]` (`usage`, `hidden`: see [Model usage](#model-usage-v1-addition)) |
| `cwds` | `re`, `cwds: string[]` (most recent first, from live + recent sessions, existing dirs only) |
| `commands` | `re`, `sessionId`, `commands: CommandInfo[]` (see [Slash commands](#slash-commands-v1-addition)) |
| `sessions.past` | `re`, `sessions: PastSession[]`, `nextCursor?`, `indexing?` (see [Session history](#session-history-v1-addition)) |
| `session.transcript` | `re`, `sessionId`, `items: TranscriptItem[]`, `hasMore` (see [Session history](#session-history-v1-addition)) |

Error codes: `not_found`, `bad_request`, `session_offline`, `forbidden`, `internal`.

### Types

```ts
type SessionSummary = {
  sessionId: string;          // phi session id
  name: string;               // session name, else tmux session (v1 addition), else first prompt
                              // line (≤60), else cwd basename
  named?: true;               // v1 addition: name is an explicit session_info name (see Smart rename)
  cwd: string;
  host: string;               // hostname
  pid: number;
  kind: "interactive" | "headless"; // headless = spawned by the hub without a terminal; "subagent": see Subagents
  status: "working" | "idle";
  model?: { provider: string; id: string; name?: string };
  thinkingLevel?: string;
  startedAt: number;          // ms epoch
  lastActivityAt: number;     // ms epoch
  lastText?: string;          // last assistant text, ≤200 chars, single line
  activity?: { tool: string; summary?: string }; // current tool while working
  usage?: { costUsd?: number; contextPercent?: number };
  commandsVersion?: string;   // v1 addition: see Slash commands
  fast?: true;                // v1 addition: fast service tier (see FORCA tabs, closable and fast mode)
  closable?: true;            // v1 addition, set by the hub: `session.close` ends it (same section)
};

type LiveState = { status: "working" | "idle"; activity?: { tool: string; summary?: string } };

type TranscriptItem =
  | { id: string; ts: number; kind: "user"; text: string; images?: number }
  | { id: string; ts: number; kind: "assistant"; text: string; thinking?: string; model?: string;
      streaming?: boolean; error?: string;
      interrupted?: true }        // additive: cut off by Send now, see Queued messages
  | { id: string; ts: number; kind: "tool"; toolCallId: string; name: string;
      summary: string;            // one line, e.g. "bash  ls -la" / "read  src/app.ts"
      args?: unknown;             // JSON, truncated to ~4 KB
      status: "running" | "ok" | "error";
      interrupted?: true;         // additive, with status "error": stopped by Send now
      output?: string;            // text, truncated to ~8 KB (head + tail)
      outputTruncated?: boolean }
  | { id: string; ts: number; kind: "note"; label?: string; text: string }; // custom messages,
      // compaction / branch summaries, user `!bash` runs, subagent results, etc.

type LiveEvent =
  | { type: "item.upsert"; item: TranscriptItem } // full item; idempotent; streaming text ≤ 8 updates/s
  | { type: "state"; state: LiveState }
  | { type: "reset"; replacedBy?: string };      // /new, resume, fork, tree nav, compaction → resubscribe
                                                 // (replacedBy: see Session replacement)
```

Ordering: an assistant message produces one `assistant` item followed by one `tool` item per tool
call (tool result merged into it when it arrives). Item ids are stable across snapshot and events,
so the client keeps a map keyed by `id` and an ordered id list; an upsert for a known id replaces in
place, an unknown id appends.

## Push notifications (hub → APNs, direct, no third party)

- Configured by `phi remote push setup --key <AuthKey.p8> --key-id <id> --team-id <id> --bundle-id <id>`
  (writes `apns.json`). Without it, pushes are silently off.
- Sent when a session goes `working → idle` (and when it fails), to every registered device that
  does **not** currently have that session in `focus`. Title = session name, body = first 140 chars
  of the final assistant text (or the error). Custom payload: `{ "hubId": "...", "sessionId": "..." }`.
  `apns-push-type: alert`, `apns-topic: <bundleId>`, `env` picks `api.sandbox.push.apple.com` vs
  `api.push.apple.com` (TestFlight builds are `production`).
- Only top-level sessions push: never a subagent session (`kind: "subagent"`) and never an
  overseer's thread, at any depth (a session whose `overseer.sessionId` names another session; see
  "Overseer threads and last error"). That covers the idle push and the question push below. The
  hub checks it when the push would go out, so a thread whose `overseer` field arrives after the
  turn ended or the question was asked stays silent too.
- APNs `410`/`BadDeviceToken` → drop that device's push registration.

## Headless sessions (`session.spawn`)

The hub starts `phi --mode rpc` in `cwd` (must exist and be inside `$HOME` unless
`--allow-root <dir>` was given), keeps its stdio, answers any RPC `extension_ui_request` with a
cancel, and sends `prompt` (if given) once the child's remote extension registers. The child is a
normal phi session: persisted, resumable from a terminal later. `session.close` ends it.
`thinkingLevel` (v1 addition) starts it with that thinking level (`--thinking`); absent, it uses the
machine's default. There is no limit on how many headless sessions a hub runs. On a computer that
runs FORCA, phi's hub starts an app's spawn as an interactive session in a FORCA tab instead (next
section); the control wire's spawns are always headless.

## FORCA tabs, closable and fast mode (v1 addition)

Additive to protocol v1; hubs and sessions after phi 1.4.0-exo.48 implement it. Older hubs ignore
`serviceTier`, never send `closable` or `fast`, and answer `session.setServiceTier` with
`error bad_request` ("unknown frame type").

### FORCA tabs for `session.spawn` / `session.resume`

When the hub's computer runs FORCA (Exowatt's desktop terminal app; its `forca` CLI on `PATH` or in
`/Applications/FORCA.app`) and `forca status` reports the runtime ready within ~3 s, an **app's**
`session.spawn`, and an app's `session.resume` of a session that is not live, start an
**interactive** phi in a new background FORCA tab (never focused), so the person sees it on the
computer at once without `/resume`. Nothing changes on the wire: the app gets the usual `ack` with
`sessionId` (and `cwd` / `cwdFallback` for a resume) once the session registers, then opens it. The
session's summary has `kind: "interactive"` and `closable: true`.

- The tab runs a launcher script (0700, in `<remote dir>/forca-launch/`, removed once the session
  registered or failed) that `cd`s to the folder (a resume: the stored session's folder, as below),
  clears the session, overseer and subagent variables the tab's shell may carry, exports
  `PHI_REMOTE_SPAWN_ID` (how the hub matches the registration to the request), `PI_TUI_MODE=1` and
  the hub's own `PI_REMOTE_DIR` / agent and session directory overrides, then `exec`s the hub's phi
  with `--model` / `--thinking` / `--name` / `--service-tier fast` as validated for a headless
  spawn, and a resume's `--session <file> --session-cwd <dir>`. The prompt is never on the command
  line: the hub sends it after registration, as for a headless session. `inline` is headless only.
- FORCA is tried in the folder's own worktree (`--worktree path:<cwd>`), then the active one.
- No usable FORCA (no CLI, runtime not ready, the tab could not be opened) → the session starts
  headless exactly as before; the hub logs why in `hub.log`. The ack timeout is the headless one; a
  FORCA tab whose session does not register in time stays open (the person sees why), and the ack
  is `ok: false internal`.
- The control wire (`ctl`, overseer threads) never uses FORCA. `PHI_REMOTE_FORCA=0` in the hub's
  environment turns it off.
- The hub remembers the tabs it started (`<remote dir>/forca-sessions.json`, by spawn id), so their
  sessions stay `closable` after a hub restart (they re-register with the same spawn id).

### `closable` (set by the hub)

`SessionSummary.closable: true` (never set by a session) marks every session `session.close` ends:
every headless session, and interactive sessions the hub itself started in a FORCA tab. Closing a
FORCA session asks it to exit as `/quit` does, then closes its tab. Any other interactive session
stays unclosable (`forbidden`).

### Fast mode: `serviceTier`, `session.setServiceTier`, `fast`

- `session.spawn` and `session.resume` (app and control wire) take `serviceTier?: "default" | "fast"`:
  `fast` starts the session with `--service-tier fast` (Anthropic fast mode / OpenAI fast
  processing), `default` or absent adds nothing. Any other value → `bad_request` ("serviceTier must
  be default or fast"). A resume of a live session ignores it (use `session.setServiceTier`).
- `session.setServiceTier { id, sessionId, tier }` turns fast mode on (`fast`) or off (`default`,
  which pins the standard tier over a `serviceTier: fast` setting, as `/fast off` does) for a live
  session, recorded in that session like `/fast`. Reply:
  `ack { re, ok: true, serviceTier: string, fastSupported: boolean }` (the tier now in effect, and
  whether the current model has a fast tier). `tier` not `default` / `fast` → `bad_request`; `fast` on
  a model without a fast tier → `bad_request` ("model <provider>/<id> has no fast mode"). On a
  subagent session it flips the run's fast mode (see
  [Requests on a subagent session](#requests-on-a-subagent-session); hubs and parent sessions before
  1.4.0-exo.53 answer `bad_request` "… is not available on a subagent session"). The control wire's
  `session.setServiceTier { sessionId, tier }` replies with the same `{ serviceTier, fastSupported }`.
- `SessionSummary.fast: true` (set by the session) while it asks for a fast tier (`fast`, or an
  explicit `ultrafast`); absent at the standard tier. A change pushes a `session.upsert`.

## App constants

| | |
|---|---|
| Display name | `phi` |
| App Store Connect name | `phi remote` |
| Bundle id | `dev.felipearce.phiremote` |
| URL scheme | `phiremote` |
| Default port | 7717 |

## Clarifications (v1, binding — resolved after the mock-hub conformance run)

Additive; everything above still holds. Both hub and app follow these.

1. **`hello.protocol`**: the app sends `protocol: 1` in `hello`. A hub closes `4426` when it is present and not `1`; absent is accepted as 1.
2. **Failures for requests whose success reply is not `ack`** (`sessions.list`, `session.subscribe`, `session.history`, `models.list`, `cwds.recent`): `error { re, code, message }`. Requests whose success reply is `ack` fail with `ack { re, ok: false, error }`.
3. **Malformed frames after auth** (bad JSON, unknown `t`, missing `id` on a request): `error { re?, code: "bad_request", message }`; the socket stays open.
4. **`session.history`**: default `limit` 120, maximum 500 (larger values are clamped). Unknown `before` id → `error not_found`. `session.subscribe` `limit` has the same default and cap.
5. **`POST /v1/pair`**: every attempt counts toward 5/min/IP. 429 body `{ "error": "rate_limited" }`; malformed body → 400 `{ "error": "bad_request" }`. The app strips spaces/dashes and uppercases before sending; the hub also normalises.
6. **`session.spawn`**: missing/non-directory `cwd` → `bad_request`; outside allowed roots → `forbidden`; a `cwd` whose volume does not answer within 2 s (offline, or macOS waiting on a permission prompt) → `internal`; unknown model → `not_found`; `serviceTier` other than `default` / `fast` → `bad_request`; `thinkingLevel` that is not one of phi's levels (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, the superset of every `models.list` `thinkingLevels`) → `bad_request` ("invalid thinkingLevel"). A valid level the model does not support is clamped by the session as `--thinking` is (a non-reasoning model reports `off`); hubs that predate `thinkingLevel` ignore it. The number of headless sessions is not capped (hubs before 1.4.0-exo.6 refused the 17th with `forbidden`). The `ack` is sent only after the child has registered (hub-side timeout 30 s, extended by 1 s for every other spawn still pending when it expires, since children started together boot together → `ack ok:false internal`). A `session.upsert` for the new session may arrive before the `ack`. `cwds.recent` lists only directories `session.spawn` would accept (a folder that does not answer within 2 s is left out).
7. **`session.setModel`** unknown model → `not_found`. **`session.setThinking`** invalid level → `bad_request`; on a non-reasoning model the level is reported as `off`.
8. **`models.list`**: `sessionId` is optional. Without it the hub answers from its own model registry (same auth/config as phi on that machine; `current`/`thinkingLevel` are the user's defaults). Used by the new-thread screen.
9. **`session.abort`** on an idle session → `ack ok:true` (no-op). Effect on the transcript: the streaming assistant item gets `error: "aborted"`, running tool items become `status: "error"`. An abort never triggers a push.
10. **Push vs focus** is per device: a push is suppressed when any connection of that device has the session in `focus`.
11. **`state` events** are sent on every status or activity change, throttled to ≤ 4/s per session with a trailing edge (the final state is always delivered). `session.upsert` throttle (≤ 2/s) is also trailing-edge.
12. **Heartbeat** = WebSocket control-frame ping/pong (iOS answers these automatically). The JSON `ping` frame is an optional app-level RTT probe.
13. **Pairing link `url` order**: MagicDNS name first, then Tailscale IPs, then any other bound non-loopback address; `127.0.0.1` only when the hub was explicitly bound to loopback only (Simulator/dev).
14. **Session removal**: `session.remove` is the only signal; subscribers drop that session's subscription.
15. **Values**: `session_offline` = the owning session is disconnected or did not answer within 15 s. Image `mimeType` ∈ `image/jpeg`, `image/png`, `image/webp`, `image/gif`. `hubId` is an opaque string (≤ 64 chars). A tool item's `ts` is when the tool call started.

## Slash commands (v1 addition)

Additive. The app can list the slash commands of a session and run one by sending `/name args` as
a prompt, exactly as typing it in the phi terminal would. A hub or session that predates this
answers `commands.list` with an error (`bad_request`, or `not_found` / `session_offline` as for any
request); the app treats any error as "no commands".

### Listing: `commands.list`

| Direction | `t` | fields |
|---|---|---|
| client → hub | `commands.list` | `id`, `sessionId` |
| hub → client | `commands` | `re`, `sessionId`, `commands: CommandInfo[]` |

```ts
type CommandInfo = {
  name: string;          // what the user types after the slash: "compact", "skill:use-subs", "mcp"
  description?: string;  // one line, ≤ 160 chars
  source: "builtin" | "extension" | "prompt" | "skill";
  argumentHint?: string; // e.g. "<name>", "[instructions]", a prompt template's argument-hint
};
```

- **Order**: `builtin`, then `extension`, `skill`, `prompt`; alphabetical (case-insensitive) within
  each group. Names are unique. At most 500 entries.
- **`builtin`**: only the built-ins a session runs without a terminal: `new`, `compact
  [instructions]`, `name <name>`, `model <provider/model>`, `thinking <level>`. Built-ins that need
  the terminal (settings, tree, resume, fork, export, fast, reload, login, ...) are never listed.
- **`skill`**: named `skill:<name>`, the phi terminal's own form (its autocomplete inserts
  `/skill:use-subs`). Not listed when the user turned skill commands off (`enableSkillCommands:
  false`).
- **`extension`**: commands registered by extensions, under the name they are invoked by (e.g.
  `mcp`; `deploy:1`, `deploy:2` when two extensions register `deploy`). Extension commands and
  prompt templates that the terminal shadows with a built-in of the same name are not listed, nor
  is phi remote's own `/remote`.
- **`prompt`**: prompt templates.
- **Failures** (success reply is not `ack`, so clarification 2 applies): `error { re, code,
  message }` with `not_found` (unknown session), `session_offline`, `bad_request`.

### Freshness: `SessionSummary.commandsVersion`

`commandsVersion?: string` is opaque and changes whenever the session's list changes (`/reload`, an
extension registering a command, skills discovered after startup); it arrives with `session.upsert`
like any summary change. Compare it for equality with the version the cached list was fetched at,
and refetch when it differs. Absent: the session predates slash commands.

### Running a command

Send `session.prompt` with `text` = `/name args`. `mode` and `images` work as for any prompt. The
session routes it as the terminal would, in this order:

1. **Built-ins** run in the session and add no transcript item; their effect shows in
   `session.upsert` (name, model, thinking level) or as a new session.
   - `/new` (no arguments) starts a new session; see [Session replacement](#session-replacement-replacedby).
     `/clear` is accepted as an alias but not listed (the terminal has no `/clear`).
   - `/compact [instructions]` compacts the context. Only on an idle session; on a working one the
     ack is `bad_request` (the terminal queues it; a remote request cannot without aborting the run).
   - `/name <name>`; `/model <provider/model>` (exact reference, from the session's scoped models
     when it has any, else every available model; unknown → `not_found`); `/thinking <level>` (one
     of the model's levels).
   - Missing or invalid arguments → `ack ok:false bad_request` with a usage message. Images with a
     built-in → `bad_request`.
2. **Built-ins that need the terminal**, and `/remote` → `ack ok:false bad_request` ("/settings needs
   the phi terminal; ...") instead of reaching the model as text.
3. **Extension commands** run (no model needed); **skills** (`/skill:<name> args`) and **prompt
   templates** (`/<template> args`) expand; the result goes to the model, steered or queued per
   `mode` like any prompt.
4. **Bare skill names** (phi remote only; the terminal does not do this): `/<name> args`, when no
   built-in, extension command or prompt template is called `<name>` but the skill `skill:<name>`
   exists (and skill commands are on), runs that skill as `/skill:<name> args`.
5. **Anything else** (an unknown `/foo`) goes to the model as plain text, as in the terminal.

`ack ok:true` means dispatched: the command started, or the prompt started or was queued. For
`/new` the ack follows the new session's registration; for `/compact` it waits up to 1 s so quick
failures ("Nothing to compact") come back as `bad_request`, and a compaction still running then is
acknowledged and lands later as a `reset`.

### Transcript

- An expanded **skill** is a `user` item whose `text` is what the user typed: `/skill:<name> args`
  (`/skill:<name>` without arguments), also when the user typed the bare name. The terminal shows the
  same prompt as a collapsed skill block followed by the request. Snapshot, history and live
  upserts agree; the session name taken from a first prompt uses the same text.
- A **prompt template** is a `user` item with the expanded text, as the terminal shows it.
- **Extension commands** and **built-ins** add no `user` item.

### Session replacement (`replacedBy`)

`/new`, and `/resume`, `/fork`, `/clone`, `/import` in the terminal, switch the phi process to a
session with a new `sessionId`. The process stays connected, and the hub sends, in order:

1. to every client subscribed to the old session: `session.event { sessionId: OLD, event: { type:
   "reset", replacedBy: NEW } }`;
2. to every client: `session.remove { sessionId: OLD, replacedBy: NEW }`;
3. `session.upsert { session: <NEW> }`.

An app that sees `replacedBy` moves the open thread to `NEW` and subscribes to it (`session.subscribe`
→ snapshot). Without `replacedBy`, `reset` and `session.remove` mean what they always meant: a session
that disconnects or ends is removed with no successor.

## Subagents (v1 addition)

Additive. A session's subagent runs (the `subagent` tool: single, parallel and chain tasks, in the
foreground or in the background) are listed as sessions of their own, `kind: "subagent"`, children of
the session that launched them. The parent's phi process serves them itself from each child's event
stream (it already runs and watches every child), so they work while the run is live and after it
has finished, with no change to the child processes.

### Opt-in: `hello.features`

| Direction | `t` | fields |
|---|---|---|
| client → hub | `hello` | ..., `features?: string[]` |

`features` lists optional additions the app understands. With `"subagents"` in it the hub sends
subagent sessions in `sessions`, `session.upsert` and `session.remove`. Without it the app never sees
one: they are left out of `sessions`, their upserts and removes are not sent, and any request naming
one fails as for an unknown session (`not_found`). Unknown features are ignored. At most 32 entries
of ≤ 64 chars are read.

### `SessionSummary` fields

```ts
type SessionSummary = {
  // ...as above, plus:
  kind: "interactive" | "headless" | "subagent";
  // kind "subagent" only:
  parentSessionId?: string;   // the session that launched it
  subagent?: {
    runId: string;
    toolCallId?: string;      // the parent's `subagent` tool call (its transcript `tool` item)
    index?: number;           // 0-based position in that call's `tasks` / `chain` (0 for `task`)
    name?: string;            // the task's explicit `name`, when it had one
    agent?: string;           // named agent definition used
    task: string;             // one line, ≤ 200 chars
    status: "running" | "done" | "failed" | "killed";
    startedAt: number;        // ms epoch
    endedAt?: number;
    turns?: number;
    toolCalls?: number;
    background?: boolean;     // launched in the background (the parent's turn did not wait)
  };
  // any session that launched subagents still listed (absent when none):
  subagents?: { running: number; total: number };
};
```

- `sessionId` of a subagent session: `<parentSessionId>~sa~<runId>` (opaque to the app; use
  `parentSessionId` to find the parent).
- `name` = the task's `name` (a name repeated within one call gets ` #2`, ` #3`, as in the
  terminal), else its `agent`, else the first line of the task (≤ 60 chars).
- `status` is `working` while the run is running, then `idle`; `subagent.status` says how it ended
  (`killed` = aborted from the phone, the `/subagents` viewer or the tool's kill action).
- `cwd`, `host`, `model` (the model the run was launched with; `provider` may be `""` when only an
  id is known), `thinkingLevel`, `activity`, `lastText`, `usage` (`costUsd`, `contextPercent`),
  `startedAt` and `lastActivityAt` are filled like any session's. `pid` is the child process's
  (the parent's until the child has started).
- `fast: true` while the run is in fast mode (started with the `subagent` tool's `fast`, or turned on
  by its `action: "fast"` or `session.setServiceTier`); absent otherwise. A change re-sends the
  summary (`session.upsert`). Since 1.4.0-exo.53.
  `commandsVersion` and `subagents` are never set on a subagent session.
- Retention: listed until the parent session ends or is replaced; at most 50 per parent, the
  oldest finished one is removed first (then the oldest).
- A parent that starts subagents before any hub has seen it does not list those runs.

### Requests on a subagent session

| Request | Effect |
|---|---|
| `session.subscribe`, `session.history` | As for any session: snapshot then live `item.upsert` / `state` events, same item kinds, ids and throttles. |
| `session.prompt` | Running: delivered to the run through its control channel; `auto` and `steer` steer it (after its current tool call), `followUp` queues it after its current turn; a run waiting on a question (`message_parent`) gets the text as the answer. `ack ok:true` = written to the run. Finished: `ack ok:false bad_request "subagent finished"`. `images` → `bad_request`. |
| `session.abort` | Kills the run (as the tool's kill action does); `ack ok:true`, also when it has already finished. |
| `session.setServiceTier` | Running: fast mode on (`fast`) or off (`default`) through the run's control channel, exactly like the `subagent` tool's `action: "fast"` (`set_fast_mode`), from the child's next model request. `ack { ok: true, serviceTier, fastSupported }` like any session (`fastSupported` is `true` when the parent does not know the run's model: the child decides). `fast` on a model without a fast tier → `bad_request` "model <provider>/<id> has no fast mode"; a run still starting → `bad_request` "the subagent is not accepting commands yet; try again"; finished → `bad_request` "subagent finished". The summary's `fast` follows. Since 1.4.0-exo.53 (hub and parent session). |
| `session.close`, `models.list`, `session.setModel`, `session.setThinking`, `commands.list` | `bad_request` (in the request's failure shape, clarification 2). |

- No push notification is ever sent for a subagent session.
- When the parent session ends, disconnects or is replaced (`/new`, `/resume`, ...), each of its
  subagent sessions gets `session.remove { sessionId }` (no `replacedBy`), before the parent's own
  `session.remove`.

### Subagent transcript

- The first item is the task: `{ id: "u:task", kind: "user", text: <task> }` (`ts` = run start).
- Then the child's messages as for any session: `assistant` items (streamed), one `tool` item per
  tool call (`t:<assistantTs>:<toolCallId>`), `note` items for displayed custom messages and
  compactions. A prompt sent from the phone appears as a `user` item with the text as typed.
  Messages from the parent agent (the tool's message action) appear as `user` items starting
  `[message from your parent agent]`.
- Kept in memory by the parent process: at most 500 items and about 512 KiB per subagent; beyond that
  the oldest are dropped and the first item becomes a `note` ("N earlier items are no longer
  kept."). Tool output is truncated as for any session.

### The `subagent` tool item in the parent's transcript

Unchanged kind (`tool`, `name: "subagent"`), so it renders as a card. `summary` is one line:
`3 subagents: ws-a, ws-b, scout` (each task's name, else agent, else first line), `2 subagents
(chain): plan → build`, `1 subagent: <name>`, `subagent  status`, `subagent  kill ws-a`,
`subagent  message ws-a  <text>`. `args` keeps its shape within the ~4 KB cap: `tasks` / `chain`
stay an array with every task's `name`, `agent`, `model`, `cwd`, `timeoutSeconds`; only the `task`
texts are shortened. The child sessions of that call are the ones whose `subagent.toolCallId` is the
item's `toolCallId`, in `subagent.index` order.

## tmux session names (v1 addition)

Additive. A phi process running inside tmux reports its tmux session:

```ts
type SessionSummary = {
  // ...as above, plus:
  tmux?: { session: string; window?: string; socket?: string };  // raw tmux session and window names
};
```

`socket` (additive) is the tmux server's socket path from `TMUX`, e.g.
`/tmp/tmux-1000/phi-overseer` for overseer threads on their private server; an overseer that
re-adopts a thread uses it to reach the thread's tmux session.

`name` precedence: an explicit session name (`/name`) always wins; else the tmux session name;
else the first prompt line; else the cwd basename. A tmux session named by a devbox tab
(`devbox-<profile>-<n>-<title>`) gives `<title>`; tmux's default numeric names (`0`, `1`, ...) are
not used. Renames reach the app within about 30 s. The app may show `tmux.session` as a subtle tag.

## Overseer threads and last error (v1 addition)

Additive. Two optional summary fields, set by phi sessions that know them; apps may ignore both:

```ts
type SessionSummary = {
  // ...as above, plus:
  overseer?: { sessionId: string; name?: string; thread?: string }; // the phi session that started
                              // this one (an "overseer"), its display name, and this thread's name
  lastError?: string;         // error of the last assistant message, ≤200 chars, single line; absent
                              // once a later assistant message ends without one (an abort is not one)
};
```

Neither changes any frame or any other field. Sessions started by an overseer may be interactive or
headless; `kind` keeps its meaning. See "Local control for agents (overseer)" in
[phi remote](remote.md).

A session with `overseer` set (to another session's id) is a thread: it never reaches the user. The
hub sends no push for it (see "Push notifications"), and its questions are its overseer's to answer
(see "Questions"). An app should not count a thread's `questions` as waiting on the user.

## Session history (v1 addition)

Both the hub (phi, Exowatt-Labs/phi) and the app (Exowatt-Labs/phi-remote) build against this
text. Additive to protocol v1; everything above still holds. Hubs since phi 1.4.0-exo.7 implement it.

### Capability

`welcome.host` gains `features?: string[]`. A hub that implements this section includes
`"history"`. The app shows past sessions and Resume only for hubs that advertise it; for an
older hub it shows one quiet line: "Update phi on <host> to see its past sessions"
(`curl -fsSL https://forca.apps.exowatt.com/downloads/phi-install.sh | sh`, then
`phi remote install`). Unknown requests to old hubs already fail with `error bad_request`.

### Requests (client -> hub)

| `t` | fields | reply |
|---|---|---|
| `sessions.past` | `id`, `limit?` (default 50, max 200), `cursor?` (opaque string from the previous reply), `query?` (string <= 200 chars), `cwd?` (exact cwd filter) | `sessions.past` |
| `session.transcript` | `id`, `sessionId`, `before?` (item id), `limit?` (default 120, max 500) | `session.transcript` |
| `session.resume` | `id`, `sessionId`, `prompt?`, `provider?`, `modelId?`, `thinkingLevel?` | `ack` with `sessionId`, `cwd?`, `cwdFallback?` |

### Replies (hub -> client)

| `t` | fields |
|---|---|
| `sessions.past` | `re`, `sessions: PastSession[]` (newest `modifiedAt` first), `nextCursor?: string` (absent = end), `indexing?: boolean` (true while the hub is still building its index; the app may re-request) |
| `session.transcript` | `re`, `sessionId`, `items: TranscriptItem[]` (oldest -> newest, the newest page when `before` is absent), `hasMore: boolean` |

Failures use clarification 2: `sessions.past` / `session.transcript` fail with
`error { re, code, message }`; `session.resume` fails with `ack { re, ok: false, error }`.

```ts
type PastSession = {
  sessionId: string;        // phi session id (the session file header id)
  title: string;            // session_info name, else first user message line (<= 120 chars), else cwd basename
  named: boolean;           // true when title came from a session_info name
  cwd: string;              // "" for very old sessions
  createdAt: number;        // epoch ms
  modifiedAt: number;       // epoch ms (last entry / file mtime)
  messageCount: number;     // user + assistant messages
  preview?: string;         // last assistant reply text, one line, <= 200 chars
  model?: { provider: string; id: string };   // last model used
  live: boolean;            // a session with this id is registered with the hub right now
  liveKind?: "interactive" | "headless";      // when live
  resumable: boolean;       // false only when the session file can no longer be read
};
```

### Semantics

1. **Which sessions.** Every stored phi session on that machine (all project dirs under the
   phi sessions dir, i.e. what `phi --resume`'s "all" scope shows), excluding: sessions with 0
   messages, subagent child sessions, and anything that is not a valid phi session file.
   Live sessions ARE included (with `live: true`) so the list is complete.
2. **Search.** `query` is a case-insensitive substring match over title, cwd and the session's
   message text (user + assistant text, like phi's /resume search). Cursor pagination applies
   to the filtered result.
3. **Transcript.** `session.transcript` works for any listed session, live or not. Items are
   built by the SAME transcript code the live session bridge uses for `session.snapshot` /
   `session.history`, so the ids and shapes match exactly what that session will produce once
   resumed (the app swaps from the stored transcript to the live one without duplicates or
   gaps). For a live session the hub may forward to the session (`snapshot`/`history`).
   Unknown `sessionId` -> `not_found`; unknown `before` -> `not_found`.
4. **Resume.** If the session is live, ack at once with its `sessionId` and `cwd` (no new
   process); a `prompt` is then delivered like `session.prompt` mode `auto`. Otherwise the hub
   starts a headless `phi --mode rpc --session <that session file>` (plus `--model` /
   `--thinking` when given, validated exactly as `session.spawn` validates them) and acks after
   the child registers (same 30 s + burst grace as spawn). The resumed live session keeps the
   SAME `sessionId` and continues the SAME file, with its full context. `prompt` (if given) is
   sent once the child registers. **Any listed session can be resumed, wherever its folder is:**
   the hub's allowed roots (`$HOME`, `--allow-root`) limit `session.spawn` only, never resume,
   because the session file is already on that machine. A missing folder never blocks a resume
   either; the hub runs the session in the first of: (a) the recorded `cwd`, if it is a
   directory; (b) that path re-rooted from another home (`/Users/<u>/X` or `/home/<u>/X` ->
   `$HOME/X`; sessions synced from another machine), if it is a directory; (c) the nearest
   existing ancestor of the recorded `cwd` other than `/`; (d) `$HOME`. The ack's `cwd` is the
   folder used, and `cwdFallback: true` is set when it differs from the recorded one (the app
   may show a quiet note such as "Resumed in ~/X: the original folder is gone"). Hubs before
   1.4.0-exo.8 omit both and refuse such resumes. Errors: unknown session -> `not_found`;
   a session file that can no longer be read -> `internal` (the child exits); a second
   concurrent resume of the same session joins the first (all ack with the same id, `cwd` and
   `cwdFallback`; one process).
   A `session.prompt` (app or relay mail) for a session that is not live but is stored on this
   machine resumes it the same way (joining a resume in progress), then delivers the prompt with
   its `mode`, `images` and `clientId`; the `ack` comes once the session took it. An app that
   still shows a session live after its process ended (it missed `session.remove` while in the
   background, or T3 Code released an idle thread) can therefore keep sending to it. Only a
   session this machine does not have answers `not_found`.
5. **Cost.** The hub keeps an index (cached by path + size + mtime, refreshed incrementally,
   warmed at hub start) so `sessions.past` answers in well under 500 ms once warm on a machine
   with ~2,500 session files / 2 GB. While cold it answers with what it has and `indexing: true`.
6. **Privacy.** Same trust as live sessions: only authenticated (paired) devices. Nothing
   leaves the machine except to the paired phone.

### App side ("one central place")

The app is the central place: it merges `sessions.past` from every paired computer into ONE
list (newest first), and persists that merged index plus the transcripts the user has opened
(bounded cache) on the phone, so sessions of an offline computer (e.g. a stopped devbox) are
still listed and readable. Resume needs that computer online.

### How phi's hub implements it

Informative; the contract above is what binds.

- **Index.** Built in the background at hub start (`src/remote/hub/history.ts`), newest files
  first, yielding to the event loop every ~8 ms. A file is re-read only when its size, mtime or
  inode changed, and then only from the last line already folded in (session files are
  append-only; a shrunk or replaced file is read again). Tool results and entry types the listing
  does not use are recognized from their first 256 bytes and never decoded; image payloads are
  dropped before parsing. Per session the hub keeps the listing fields and the lower-cased
  user + assistant text (skill prompts as typed, `/skill:name args`), never transcripts.
  `sessions.past` refreshes first when the index is older than 2 s (a no-change refresh stats
  every file: ~15 ms for 2,400 files). Measured on a laptop with 2,404 files / 2.2 GB: first build
  ~2 s; warm `sessions.past` p50 0.7 ms without a query, 4–10 ms with one (max ~35 ms, when it
  includes the refresh); about 15 MB of search text, ~65 MB more hub RSS.
- **Fields.** `title` is the latest `session_info` name, else the first non-empty line of the
  first user message, else the cwd basename (else the first 8 chars of the id). `modifiedAt` is
  the newest entry timestamp in the file (never before `createdAt`); `model` is the latest of the
  assistant messages' model and `model_change` entries; `preview` is the text of the last
  assistant message that has text. Two files claiming one session id: the most recently active
  one is listed. `resumable` is false only when the file can no longer be read (a listed file
  always parsed); the folder is not consulted (hubs before 1.4.0-exo.8 also set it false outside
  the allowed roots).
- **Subagents.** phi's `subagent` tool runs its children with `--no-session`, so no child session
  is ever stored; their live threads (`kind: "subagent"`) are never listed. A session file whose
  header carries a `subagent` marker is excluded as well.
- **Transcript.** A stored page is `storedTranscript()` (`src/extensions/remote/transcript.ts`):
  the bridge's own `walkBranch` over the branch the session manager would resume (leaf = last
  entry), with no in-flight records and a tool call that has no result shown as `error` — exactly
  what the resumed session's bridge renders while idle. Only the lines a page needs are parsed
  (ids and parents come from each line's first bytes; entries are parsed backwards from the leaf
  in growing windows). At most two stored transcripts are read at once. A live session is asked
  for its own `snapshot` / `history` (so in-flight items are included); if it goes away while
  asked, its file answers.
- **Resume.** The child is `phi --mode rpc --session <file> --session-cwd <dir> [--model p/id]
  [--thinking level]`, started in `<dir>` (the folder chosen above), with the same environment
  rules as `session.spawn`. `--session-cwd` makes phi keep the session's id and file and run it
  in `<dir>` instead of the header's cwd: without it phi in rpc mode exits when the recorded
  folder is gone (`Stored session working directory does not exist`). A live session's
  resume ignores `provider` / `modelId` / `thinkingLevel` (use `session.setModel` /
  `session.setThinking`); a joining resume's model arguments are ignored too (the first one
  started the child), but each joining `prompt` is delivered, in order. For the first 10 s after
  the hub starts, a resume of a session that is not live waits (up to the rest of those 10 s) for
  it to re-register: sessions that ran before a hub restart reconnect within ~5 s, and resuming
  one of them before that would start a second process on its file.

## Overseers (v1 addition)

The hub (phi, Exowatt-Labs/phi) and the app (Exowatt-Labs/phi-remote) build against this text. It is
additive to protocol v1; everything above still holds. Hubs since phi 1.4.0-exo.12 implement it.

An overseer is a phi session that starts and manages other phi sessions, its **threads**, with the
`overseer` tool. Thread sessions report `summary.overseer = { sessionId, name?, thread? }` (see
"Overseer threads and last error" above). Each overseer keeps a registry file
`<agentDir>/overseer/<overseerSessionId>.json` (`src/extensions/overseer/registry.ts`, `types.ts`
`ThreadRecord`) that lists every thread it started or adopted: running, exited and closed.

### Capability

`welcome.host.features` includes `"overseer"` on hubs that implement this section. The app shows
overseer UI only for those hubs. For older hubs it may still group live threads by
`summary.overseer`, but it does not offer starting an overseer from the phone.

### Summary fields

```ts
type SessionSummary = { /* existing fields, plus: */
  isOverseer?: true;   // this session has an overseer registry file with at least one thread,
                       // or a live session names it in summary.overseer.sessionId
  threadCounts?: { total: number; working: number; idle: number; error: number; exited: number; closed: number };
                       // on overseers only; computed by the hub from the registry plus live summaries.
                       // "error": live threads with lastError. "exited": state exited, or registered but not
                       // live. "closed": state closed.
};
type PastSession = { /* existing fields, plus: */
  overseer?: { sessionId: string; name?: string; thread?: string };  // from the registry files (inverse index)
  isOverseer?: true;
};
```

When a registry file changes, the hub sends a `session.upsert` for the overseer, so its
`threadCounts` stay fresh. Watch `<agentDir>/overseer/` (fs.watch, debounced) or refresh it on the
existing 30 s rescan. It must never be slower than one update every 5 s while a thread is working.

### Requests

| `t` | fields | reply |
|---|---|---|
| `overseer.board` | `id`, `sessionId` (the overseer) | `overseer.board` |
| `session.spawn` | adds optional `name?: string` (one line, at most 200 chars, passed as `--name`, as the ctl spawn already does) | unchanged |

```ts
// hub -> client
type OverseerBoard = {
  t: "overseer.board"; re: string; sessionId: string; name?: string;  // the overseer's session name
  threads: BoardThread[];  // registry order (createdAt ascending)
};
type BoardThread = {
  name: string; sessionId: string;
  backend: "tmux" | "headless" | "external"; adopted?: boolean;
  cwd: string; model?: string; thinking?: string;            // model = "provider/id"
  fast?: true;                                               // fast mode: live summary when live, else registry record
  state: "running" | "exited" | "closed";                    // registry state
  live: boolean;                                             // registered with the hub right now
  status?: "working" | "idle";                               // live summary status when live
  activity?: string;                                         // live summary activity (current tool, etc.)
  lastText?: string; lastError?: string;                     // live summary first, else registry
  costUsd?: number; contextPercent?: number;
  createdAt: number; lastActivityAt?: number; exitedAt?: number; closedAt?: number;
  subagentModels?: { default?: string; allow?: string[] };
};
```

An unknown overseer (no registry file and no live thread naming it) gets `error not_found`. A
corrupt registry file gets `error internal` with a short message; never crash the hub. Also add
`overseer.board` with the same reply `data` to the ctl op table, if cheap.

### Starting an overseer from the phone (app behaviour; no extra hub op)

The app spawns a headless session (`session.spawn`) with `name: "Overseer · <goal, first ~40 chars>"`
and a first `prompt` that invokes the overseer skill with the goal. Use the command the hub's
`commands.list` reports for the overseer skill (e.g. `/skill:overseer` or `/overseer`). If none is
listed, send plain text that starts with "Act as overseer (use the overseer tool): ". The app
appends the user's thread defaults to that prompt in plain words: thread model and thinking,
thread window (`auto` or `headless`), subagent model policy, how many threads at most.
"Add a thread" on an existing overseer sends that overseer a normal `session.prompt`
(mode `auto`): "Start a new thread: <description>" plus the same defaults.

### How phi's hub implements it

Informative; the contract above is what binds.

- **Registry index** (`src/remote/hub/overseers.ts`). The hub watches `<agentDir>/overseer/`
  (fs.watch, 150 ms debounce) and also re-scans it every 5 s, which picks up a directory created
  after the hub started. A scan stats every `<id>.json` (temp files `<id>.json.<hex>.tmp` are
  skipped) and reads a file only when its mtime, size or inode changed; all I/O is async, one scan
  runs at a time, and files over 8 MiB are not read. Records the overseer itself would reject
  (no `sessionId`, unknown `backend` / `state`) are skipped; text fields are cut to one line.
  `overseer.board` re-reads the requested file first if it changed.
- **Corrupt files.** A file that does not parse is logged once in `hub.log`, keeps its last good
  threads for `isOverseer`, `threadCounts` and past-session links, and makes `overseer.board`
  answer `internal` (`overseer registry of <id> is unreadable: not valid JSON`) until it parses again.
- **Counts.** The six buckets are disjoint and sum to `total`. Live status beats registry state: a
  live thread counts as `working` (status working), else `error` (has `lastError`), else `idle`,
  whatever its registry state. A thread that is not live counts as `closed` (registry state closed)
  or `exited` (anything else). Live sessions naming the overseer that its registry does not list
  yet count as live threads. The overseer's `session.upsert` is re-sent (throttled like any upsert,
  500 ms) whenever its counts change: a thread registers, leaves, changes status or error, or the
  registry file changes. A session cannot set `isOverseer` / `threadCounts` itself; the hub drops
  them from what it sends. The control wire's `sessions.list`, `session.snapshot` and `status`
  carry the same fields.
- **Board.** A live thread's `cwd`, `model`, `thinking`, `status`, `activity` (`"<tool> <summary>"`,
  only while working), `lastText`, `costUsd`, `contextPercent` and `lastActivityAt` come from its
  live summary, and its `lastError` only from the live summary (a live thread without one has
  none). Threads the registry does not list yet follow the registry's threads, oldest first, with
  `state: "running"`. `name` is the overseer's live session name, else its stored session's title,
  else the `overseer.name` a live thread reports.
- **Past sessions.** `PastSession.overseer` is the live session's own `summary.overseer` when it
  is live, else the registry that lists it (a thread in two registries: an open record beats a
  closed one, then the newest); `name` is filled in as for the board.
- **Spawn `name`.** Validated as for the control wire (one non-blank line of at most 200
  characters, trimmed); anything else is `ack` `bad_request` and starts nothing. Apps still cannot
  pass `appendSystemPrompt` or `env`.

## Waits (v1 addition)

Additive to protocol v1. Sessions and hubs since phi 1.4.0-exo.20 implement it. A session's
`waiting_on` board (the built-in `waiting` extension, `docs/fork/waiting-on.md` in the repo root:
what the agent waits on outside itself — a render, CI, a PR merge, a reply) reaches the phone, so a
session waiting on CI no longer looks idle or dead.

### Capability

`welcome.host.features` includes `"waits"` on hubs that forward the fields below.

### Fields

```ts
/** One wait, as the phone sees it. Times are epoch ms (session host clock). */
type WaitView = {
  id: string;                 // "w1"
  what: string;               // label, e.g. "4K renders on dodo-sim"
  detail?: string;            // live status line, e.g. "frame 21/36"
  status: "waiting" | "done" | "failed" | "cancelled";
  startedAt: number;
  etaAt?: number;
  progress?: number;          // 0..100
  heartbeatMinutes?: number;
  nextBeatAt?: number;        // only while waiting with a heartbeat that is not paused
  heartbeatPaused?: true;     // runaway guard tripped (too many unanswered heartbeats)
  check?: string;             // how the agent checks (command / URL / channel)
  endedAt?: number;
  result?: string;            // one-line outcome on done / failed / cancelled
};
type SessionSummary = { /* existing fields, plus: */ waits?: WaitView[] };
type LiveState = { /* existing fields, plus: */ waits?: WaitView[] };
```

### Semantics

- `waits` is the wait store's current list in store order: every open wait plus settled ones still
  lingering (the extension prunes settled waits ~8 s after the last one closes).
- A session that supports waits always reports `waits` (`[]` when nothing), so the app can tell
  "supports, nothing open" (`[]`) from "older session" (absent). Subagent sessions never carry it.
- It changes only when the store does (start, update, done, a heartbeat fired, prune, restore when
  the session starts), never per second: the app ticks elapsed / ETA / heartbeat clocks locally.
- It rides on `sessions.list` and `session.upsert` summaries, on `state` live events and on the
  `snapshot` reply's `state`. The hub forwards it as the session sent it (arrays only; entries
  without a string `id` and `what` are dropped; at most 50) and keeps the summary in step with
  `state` events.
- Heartbeats (`customType: "waiting-heartbeat"`) are `note` items with `label: "waiting-heartbeat"`
  and `text: "Heartbeat · re-checking <labels joined by ", ">"`, not the prompt sent to the model.
- `waiting_on` tool calls stay ordinary `tool` items (name `waiting_on`, `args` = the call's
  arguments, `output` = the result text, whose first line describes the wait).

### App fallback for older sessions (no `waits`)

Derive waits by replaying the session's `waiting_on` tool items in transcript order (`args.action`
start / update / done; the id from the output text `w<N> "<what>"`; ETA from the output's
`(in 1h02m)` relative to the item `ts`; progress `NN%`; heartbeat `heartbeat every Nm`). Best
effort; never crash on odd text.

## Queued messages (v1 addition)

Additive to protocol v1. Sessions and hubs since phi 1.4.0-exo.21 implement it. A prompt sent
while the agent works is queued by phi (steer: delivered at the next tool boundary; followUp: after
the run). The phone shows that queue, as it is, the moment the message is accepted, and can
"Send now" (the terminal's Ctrl+Enter) or remove one message.

### Capability

`welcome.host.features` includes `"queue"` on hubs that forward the fields and ops below. Sessions
that support it always report `queue` (`[]` when empty); an older session leaves it absent.

### Fields

```ts
type QueuedMessage = {
  id: string;                 // process-local, "q3"; stable while queued (unqueue keeps the others' ids)
  text: string;               // as typed: an expanded skill reads "/skill:name args"
  mode: "steer" | "followUp";
  ts: number;                 // epoch ms queued (session host clock)
  images?: number;            // attached images (app prompts)
  source?: "app" | "tui" | "other"; // session.prompt / typed in that phi's terminal / anything else
  clientId?: string;          // session.prompt.clientId that queued it
};
type SessionSummary = { /* existing fields, plus: */ queue?: QueuedMessage[] };
type LiveState = { /* existing fields, plus: */ queue?: QueuedMessage[] };
// The user transcript item that delivered queued messages names them:
type UserItem = { /* existing fields, plus: */ queueIds?: string[]; clientIds?: string[] };
```

`queue` rides on `sessions.list` / `session.upsert` summaries, `state` live events and the
`snapshot` reply's `state`, in delivery order (steering first, then follow-ups). The hub keeps
entries with a string `id` and `text` and a valid `mode` (at most 50, text capped at 4000 chars)
and keeps the summary in step with `state` events.

### Requests

```ts
// session.prompt gains an optional client-chosen id, echoed on the queued entry and the user item:
{ t: "session.prompt", id, sessionId, text, mode?, images?, clientId?: string }
// ack when the session was busy and the prompt was queued (else the usual { ok: true }):
{ t: "ack", re, ok: true, queued: true, queueId: "q3" }

// Send now (Ctrl+Enter). Steering messages queued: interrupt the current step only; the run goes
// on with every queued steer as its next user messages, follow-ups stay queued. Follow-ups only:
// take every queued message, abort the run (shown as aborted, like Escape), send them as ONE
// prompt (texts joined by a blank line, images kept). Idle or empty: no-op.
{ t: "session.sendNow", id, sessionId }
{ t: "ack", re, ok: true, sent: 2 }     // number of queued messages sent (0 = nothing to do)
{ t: "ack", re, ok: true, sent: 2, interrupted: true } // only the current step was interrupted

// Remove one queued message; the others stay queued, in order, under their ids.
{ t: "session.unqueue", id, sessionId, queueId }
{ t: "ack", re, ok: true }              // error not_found when it is no longer queued
```

### Semantics (no gap, no duplicate)

- A queued message stays in `queue` until its user item exists: the session sends the delivered
  `item.upsert` (kind `user`, `queueIds` = the entries it delivered, `clientIds` their client ids)
  BEFORE the `state` event with the shorter queue. The app can drop its optimistic bubble on either
  signal and never shows the message twice or not at all.
- Send now that interrupted a step (`interrupted: true`): the session stays working and each
  steer is delivered within the same run as its own user item, tagged with `queueIds` like any
  steering delivery. The idle push comes when that run ends.
- What a step interrupt leaves in the transcript. It is not an abort, so nothing gets
  `error: "aborted"`:
  - An assistant reply that was streaming keeps its partial text and gets `interrupted: true`
    with no `error`. Tool calls it had started to stream are dropped from the message, so they
    never become tool items.
  - Tool items of the interrupted batch end with `status: "error"` and `interrupted: true`, and
    their `output` starts with "Interrupted: the user sent a message" (then the call's own output,
    if it had any). That covers calls that were running and calls that never started. None stays
    `running`.
  - Both fields are additive. An app that does not know them shows the partial reply as a normal
    reply and the tool items as failed with that output. The same fields appear in snapshots,
    `session.history` and stored transcripts, since they come from the persisted messages.
- Send now that aborted and resent: the combined user item names every sent entry in `queueIds`;
  they remain listed until then. Unqueue: the remaining entries keep their ids while they are re-queued.
- A message that leaves phi's queue without being delivered (the terminal user pressed Escape and
  the queue went back into the editor) disappears after at most 1 s.
- `session.prompt` while the session is being transferred fails with `busy` (see "Transfer").

## Agent channel (v1 addition)

Agents talk to a session too: an overseer to its threads, `ro`, agent mail between sessions,
subagents to their parent. That traffic reaches the session's model as a hidden custom message
(`customType` `agent-channel`, `agent_mail`, `overseer_event`, `subagent_message`,
`subagent-results`, ... — `AGENT_CHANNEL_CUSTOM_TYPES` in `src/core/agent-channel.ts`), never as
the user's prompt. The app sees none of it and needs no change:

- No `user` item, no `note` item, no `queue` entry, no title, preview or search text, live or
  stored, whatever `display` an older session stored it with.
- Older phi versions and older `ro` sent agent traffic as user prompts with a machine-made header
  (`[overseer <name> (<8 hex>)]`, `[remote-overseer]`, `[message from agent "…" (…) in … — another
  phi session, not the user]`, `[message from your parent agent]`). Those are hidden too: the
  session drops them from its items, queue and summary, and the hub drops them from what an older
  session sends (`item.upsert`, snapshots, `session.history`, `session.transcript`, `queue`).
- A `session.prompt` whose text has such a header, with no `images` and no `clientId`, is delivered
  over the agent channel instead (`followUp` stays a follow-up, anything else steers). The app's
  own prompts always carry a `clientId`, so they never take this path.
- Agents use the control wire's `session.message` ([remote.md](remote.md), "Local control for
  agents"), which the hub forwards to the session as op `agentMessage { text, mode, from? }`. It is
  not an app frame and is never mailed.
- What stays a prompt: the app's `session.prompt` and mailed frames (the user's own input); slash
  commands, since only a prompt runs one (smart rename's `/name`, an overseer's `/compact`); and the
  `prompt` of `session.spawn` / `session.resume`, which is the thread's task, its first user message,
  meant to be read in its transcript.

## Questions (v1 addition)

Additive to protocol v1. Sessions and hubs after phi 1.4.0-exo.42 implement it. When the agent
asks the user something and waits (the `questionnaire` tool's form, or an extension's `select` /
`confirm` / `input` dialog), the phone shows the same question and can answer it. The terminal and
the phone ask at once; the first answer wins and closes the other side. A headless session spawned
from the phone has no terminal: there only the phone can answer, and it offers the `questionnaire`
tool (other headless sessions cancel dialogs as before).

### Capability

`welcome.host.features` includes `"questions"` on hubs that forward the fields and the op below.
Sessions that support it always report `questions` (`[]` when nothing is pending); an older session
leaves it absent. Without the feature, the app shows no question UI and sends no `session.answer`.

### Fields

```ts
type PendingQuestionOption = { label: string; description?: string };
type PendingQuestionItem = {
  question: string;           // may span lines
  header: string;             // short label, ≤ 24 chars from phi ("Scope"; "Q2" when the agent gave none)
  options: PendingQuestionOption[]; // in order; [] = free-text question
  multiSelect: boolean;       // several options may be checked
  allowOther: boolean;        // the user may type their own answer; always true for free text
  placeholder?: string;       // hint for the text field (input dialogs)
};
type PendingQuestion = {
  id: string;                 // process-local, "k3"; stable while pending, never reused by that process
  kind: "questionnaire" | "select" | "confirm" | "input";
  title?: string;             // questionnaire title / confirm dialog title
  questions: PendingQuestionItem[]; // ≥ 1; exactly 1 for select, confirm (options Yes, No) and input (free text)
  askedAt: number;            // epoch ms (session host clock)
  toolCallId?: string;        // questionnaire: the tool item's toolCallId
  expiresAt?: number;         // the dialog closes on its own, unanswered, at this time
};
type QuestionAnswer = { selected: string[]; other?: string }; // checked labels (option order) + typed text

type SessionSummary = { /* existing fields, plus: */ questions?: PendingQuestion[] };
type LiveState = { /* existing fields, plus: */ questions?: PendingQuestion[] };

// A finished questionnaire call carries its stored questions and answers (index-aligned):
type ToolItem = { /* existing fields, plus: */ questionnaire?: {
  status: "finished" | "cancelled";   // cancelled: closed early; answers hold what was answered
  title?: string;
  questions: { header: string; question: string; multiSelect?: true }[];
  answers: (QuestionAnswer | null)[]; // null = unanswered
} };
```

`questions` rides on `sessions.list` / `session.upsert` summaries, on `state` live events and on
the `snapshot` reply's `state`, oldest first. The hub keeps well-formed entries (known `kind`, 1-30
questions, at most 100 options each, at most 20 pending per session; labels are never altered) and
keeps the summary in step with `state` events. `questionnaire` is set on `questionnaire` tool items
with status `ok`, live and stored alike.

### Requests

```ts
// Answer: one entry per question (index-aligned; null or missing = unanswered).
{ t: "session.answer", id, sessionId, questionId: "k3", answers: [{ selected: ["API"] }, { selected: [], other: "be brief" }] }
// Cancel (the terminal's Esc): answers, when given, are the partial answers to keep.
{ t: "session.answer", id, sessionId, questionId: "k3", cancel: true, answers?: [...] }
{ t: "ack", re, ok: true }
// error not_found: no longer pending (answered in the terminal, cancelled, timed out)
// error bad_request: an answer the terminal could not produce (below)
```

### Semantics

- An answer must be one the terminal could give: `selected` labels must be options of that
  question (sent back in option order); more than one only when `multiSelect`; `other` only when
  `allowOther`; a pick-one question takes a label OR typed text, not both. `select` and `confirm`
  need exactly one label unless cancelled. Questionnaire text is trimmed; `input` text is kept as
  typed (empty allowed).
- What the session does with it, exactly as with the terminal's answer:
  - `questionnaire`: the tool result. `finished` with every unanswered question listed as such,
    `cancelled` keeping the answers given so far.
  - `select`: the label. `confirm`: `Yes` → true, `No` → false. `input`: the text.
  - Cancel: undefined / false, as Esc in the terminal.
- The question leaves `questions` the moment it is answered (either side), cancelled, aborted (the
  run was stopped) or timed out (`expiresAt`). An answer that lost the race gets `not_found`.
- Push: when a top-level session asks a new question, the hub sends one push
  (`"<session name> needs your answer"`; body: the title, else the question, plus a confirm's
  message, or "Release plan (3 questions)") after the usual debounce, unless
  it was already answered or a device has that session in focus. Subagent sessions never carry
  `questions`; `session.answer` on them is `bad_request`.
- Threads: an overseer's thread (`overseer` set) sends no question push. It still lists
  `questions`, and the phone can still answer one when the user opens that thread, but its overseer
  is who answers: the overseer polls `sessions.list`, gets one `[overseer]` question update per new
  question, and answers with the hub control op `session.answer` (`sessionId`, `questionId`,
  `answers?`, `cancel?`; same checks, reply `{}`). A headless thread never lists a question: its
  dialogs are cancelled at once (as in any headless session not spawned from the phone) and it is not
  offered the `questionnaire` tool, so it asks its overseer with `report_to_overseer`.
- Questions with more than 100 options, duplicate option labels or more than 30 questions stay
  terminal-only (never listed).

## Command usage (v1 addition)

Additive to protocol v1; hubs since phi 1.4.0-exo.21 (`welcome.host.features` includes
`"commandsUsage"`). How often each slash command / skill was invoked on this machine, so the app can
order its quick actions by real use.

```ts
{ t: "commands.usage", id, sessionId?: string }   // sessionId is accepted and ignored (machine-wide)
{ t: "commands.usage", re, items: { name: string; uses: number; lastUsedAt: number }[], indexing?: true }
```

- `name` is `CommandInfo.name` form: `compact`, `skill:use-subs`. Counted from user messages in
  every stored session on this machine (subagent transcripts excluded) over the last 60 days: a
  message starting `/name` (a single word, not a path) or an expanded `<skill name="x">` block
  (counted as `skill:x`). `lastUsedAt` is epoch ms.
- Sorted by `uses` descending, then `lastUsedAt`; at most 300 items. Cached for 10 minutes.
- `indexing: true`: the session history index was still building and the counts are partial; ask
  again later.

## Model usage (v1 addition)

Additive to protocol v1 (`welcome.host.features` includes `"modelsUsage"`). Every `models` reply,
with or without a `sessionId`, carries two optional fields per model so the app can order its model
picker by real use and leave duplicates out of it. No new request; older apps ignore the fields.

```ts
interface ModelInfo {
  provider: string; id: string; name: string; reasoning: boolean;
  /** Absent: not used on this machine in the last 60 days. */
  usage?: { uses: number; sessions: number; lastUsedAt: number };
  /** A duplicate of another listed entry of the same provider; still valid everywhere. */
  hidden?: true;
}
```

- `usage`: assistant responses (`uses`) and sessions with at least one response (`sessions`) by that
  exact `provider/id` in every stored session on this machine (subagent transcripts excluded) over
  the last 60 days, counted by UTC day; `lastUsedAt` is the newest response, epoch ms. Folded from
  the session history index (no extra file reads), cached for 10 minutes. A reply waits at most
  1.5 s for the index; while the first build is still running the counts are partial (and not
  cached).
- `hidden`: entries a picker should list only when searching:
  - regional inference-profile copies (`us.` / `eu.` / `apac.` / `au.` / `jp.` / `ca.` / `in.` /
    `us-gov.` / `global.` + `vendor.model`, e.g. Bedrock's `eu.anthropic.claude-opus-5-5`): of one
    provider's copies of a model one stays listed, the most used, else the one for the hub's
    `AWS_REGION` (`us-*` → `us.`, `eu-*` → `eu.`, ...; `us.` when unset), else `global.`, else the
    unprefixed id;
  - dated snapshots (`claude-haiku-4-5-20251001`, `gpt-4o-2024-08-06`) when the same provider lists
    the undated alias (or `<alias>-latest`).

  A model with `usage`, and the reply's `current` model, is never hidden. `session.setModel` and
  `session.spawn` accept hidden models like any other.
- Without the feature (older hubs) the app cannot tell "unused" from "unknown" and ranks by its own
  pick history only.

## Claude usage (v1 addition)

Additive to protocol v1 (`welcome.host.features` includes `"claudeUsage"`). The rate limits, extra
usage and spend of the Anthropic subscription signed in on this machine (`/login anthropic`, the
auth.json `anthropic` credential with `type: "oauth"`), as Claude Code's `/usage` shows them.

```ts
{ t: "claude.usage", id, refresh?: boolean }
{ t: "claude.usage", re, usage: ClaudeUsageData }

interface ClaudeUsageData {
  status: "ok" | "not_configured" | "not_oauth" | "error";
  fetchedAt: number;            // epoch ms, hub clock
  error?: string;               // status "error": e.g. "HTTP 401: ..."
  account?: { email?; displayName?; orgName?; orgType?; seatTier?; rateLimitTier?; plan? };
  windows: { key: string; label: string; utilization: number; resetsAt?: string }[];
  extraUsage?: { enabled: boolean; monthlyLimitCents?; usedCreditsCents?; utilization?; currency? };
  spend?: { percent?: number; severity?: string };
}
```

- `not_configured`: no `anthropic` credential on this machine; `not_oauth`: it is an API key. Neither
  makes a request. `error`: the token refresh or the usage request failed.
- The hub refreshes the OAuth token like phi does (written back to auth.json), then reads
  `GET https://api.anthropic.com/api/oauth/usage` and, best effort, `/api/oauth/profile`
  (`anthropic-beta: oauth-2025-04-20`, 10 s timeout each). A failing profile leaves `account` out.
- `windows`: the non-null windows in order `five_hour` ("5-hour"), `seven_day` ("7-day"),
  `seven_day_opus`, `seven_day_sonnet`, `seven_day_oauth_apps`, `seven_day_cowork`, then the
  structured `limits[]` entries (key `limit:<kind>[:<model>]`, e.g. `limit:weekly_scoped:fable`,
  label "7-day Fable"); one window per label. `utilization` is a percentage, 0..100; `resetsAt` ISO
  8601. Enterprise seats return no windows, only `extraUsage` (cents) and `spend`.
- `account.plan`: "Enterprise", "Team", "Claude Max" or "Claude Pro". Apps that read several
  machines can dedupe by `account.email` + `account.orgName`.
- Answers are cached for 20 s (errors are not); `refresh: true` fetches again.

## Smart rename (v1 addition)

Additive to protocol v1 (`welcome.host.features` includes `"smartRename"`). The hub names sessions
with a short title written by an Anthropic model from the session's first turns.

```ts
{ t: "session.smartRename", id, sessionId: string, force?: boolean }
{ t: "session.smartRename", re, result: SmartRenameItemResult }

{ t: "sessions.smartRename", id, sessionIds?: string[], scope?: "live" | "recent" | "all", limit?: number }
{ t: "sessions.smartRename", re, results: SmartRenameItemResult[], renamed: number, skipped: number, failed: number }

interface SmartRenameItemResult {
  sessionId: string;
  status: "renamed" | "skipped" | "failed";
  name?: string;     // renamed: the new name; skipped already_named: the current one
  reason?: string;   // skipped: "already_named" | "subagent" | "empty" | "not_found"
  error?: string;    // failed: plain words, e.g. "Anthropic OAuth subscription not signed in on this computer"
}
```

- `SessionSummary.named?: true`: the session's name is an explicit `session_info` name (`/name`, the
  phone, smart rename), not derived from its first message. Without `force`, sessions that are
  already named are `skipped` with `already_named` (a live session counts as named when its summary
  or its file says so), as are subagent sessions (`subagent`) and sessions without message text
  (`empty`).
- Only this machine's Anthropic subscription is used (auth.json `anthropic`, `type: "oauth"`,
  refreshed like phi does), against api.anthropic.com: never an API key, a gateway or another
  provider. Models in order: `claude-sonnet-5-5`, `claude-sonnet-4-6`, `claude-sonnet-4-5`,
  `claude-haiku-5-5`, `claude-haiku-4-5`, moving on when the catalog lacks one or Anthropic answers
  404 / not found. Low thinking, no prompt caching.
- Input: the folder name plus about six turns of the session (≤ 2500 characters, code blocks
  dropped). Output: one plain line, ≤ 60 characters (quotes, markdown, a "Title:" prefix and a
  trailing period removed); an empty title fails that session.
- Applying the name: a live session gets the `setName` op (as `/name`; it re-sends its summary
  with `named: true`). A live session from before `setName` gets `/name <title>` when idle; while
  working, a `session_info` entry is appended to its file and the hub shows the name until the
  session's next summary. A stored session gets a `session_info` entry appended to its file
  (parent: the file's last entry), so `/resume` and `history.list` show the name.
- `sessions.smartRename` with `sessionIds` renames those; without, the unnamed top-level live
  sessions plus, for `scope` `recent` (default), the unnamed stored sessions active in the last
  24 hours, or for `all` every unnamed stored session, newest first. At most `limit` (default 25,
  max 100), four at a time. The reply comes when every session is done.
- `bad_request` (an `error` frame): no `sessionId`, `sessionIds` not a list of ids, an unknown
  `scope`, or `limit` < 1. Per-session failures are results, never an `error` frame.

## Transfer (v1 addition)

Additive to protocol v1; hubs since phi 1.4.0-exo.21 (`welcome.host.features` includes
`"transfer"`). Moves a session from this computer to another one in `db device` (the Exowatt devbox
CLI): syncs the transcript there with `db sync`, verifies the copy over ssh, and, when the app says
so, ends the session here. The app then resumes it on the target's hub (`session.resume` with the
returned `sessionFile`'s session id), which needs the target paired. See
[docs/fork/remote-transfer.md](../../../docs/fork/remote-transfer.md) for setup.

### Requests and replies

```ts
{ t: "transfer.devices", id }
{ t: "transfer.devices", re, devices: { alias: string; host?: string; label: string; default?: true }[], error?: string }
// error: db missing / too old (needs 0.6.8+) / `db device` failed; devices is [] then.

{ t: "session.transfer", id, sessionId, device }     // device = an alias from transfer.devices
// success, after the copy on the target is verified (the session is NOT closed yet):
{ t: "ack", re, ok: true,
  transferId: "tr_…", device: "aws", remoteHost: "devbox",
  remoteHostname?: string,   // `hostname` on the target
  remoteHubId?: string,      // the target's ~/.pi/agent/remote/hub-id, to find it among paired hubs
  remoteCwd: string,         // same path, else the $HOME-relative one, else the target's $HOME
  cwdFallback?: true,        // remoteCwd is the target's $HOME (the project folder is not there)
  sessionFile: string }      // the transcript path on the target
// failure: { t: "ack", re, ok: false, error: { code, message } } with code
//   busy       — the session is working, is being resumed, or is already being transferred
//   not_found  — no transcript on disk yet, or an unknown device
//   internal   — everything else; message is a plain-words reason (unreachable box, sync failed,
//                the copy there is newer / diverged, cancelled). transfer.progress `code` refines it.

{ t: "session.transfer.finish", id, sessionId, transferId }  // end the session here
{ t: "ack", re, ok: true }
// errors: not_found (no such transfer), busy (not verified yet, or the transcript changed here after
// it was copied: cancel and transfer again), or the close failed (the session is still moved).

{ t: "session.transfer.cancel", id, sessionId, transferId? } // stop; the session stays here
{ t: "ack", re, ok: true }      // always ok (nothing to cancel is fine)
```

### Progress (unsolicited, top level — not a `session.event`)

```ts
{ t: "transfer.progress", transferId, sessionId,
  phase: "prepare" | "sync" | "verify" | "close",
  status: "active" | "done" | "failed",
  detail?: string,   // human step text, or the reason on failed
  line?: string,     // one output line of the running step (db sync), throttled to 4/s
  pct?: number,      // 0..100 when a line carries one
  code?: string }    // on failed: busy | cancelled | expired | changed | close | not_found | setup
                     //            | unreachable | sync | ahead | diverged | internal
```

Sent to the app that started the transfer, apps subscribed to the session and apps whose
`hello.features` include `"transfer"`. Order: `prepare` active/done → `sync` active, lines, done →
`verify` active, lines, done (the ack follows) → on finish `close` active → done. A failure sends
one `failed` frame in the phase it happened.

### Semantics

- While a transfer is running or verified, the session refuses `session.prompt` and a prompted
  `session.resume` with `busy`; it is not closed until `session.transfer.finish`.
- A verified transfer that is neither finished nor cancelled expires after 15 minutes
  (`transfer.progress` failed, code `expired`); the session stays here.
- The target copy must equal the local file (size + sha256). Behind or missing: one more `db sync`
  pass. Newer there, or same size with different content: refused, nothing is overwritten.
- ssh to the target: retries at 5 s and 10 s on connection failures, then one
  `devbox doctor --fix`, then a plain-words failure. `db sync` reporting `<device>  skipped:` is a
  failure (it exits 0).
- Finish re-checks that the local transcript did not change, then closes the session here:
  headless ends its process; an interactive one exits as `/quit` does (session op `close` with
  `args.transfer: true`). Sessions older than 1.4.0-exo.21 answer `forbidden` (quit it by hand).
- After finish, `sessions.past` rows for it carry `transferredTo: { device, host?, at }` while it is
  not live here (persisted in `~/.pi/agent/remote/transfers.json`; cleared when the session
  registers here again).

## Inline displays (v1 addition)

Additive to protocol v1. phi's `inline_display` tool paints a terminal frame in the transcript (charts,
tables, dashboards: exact/Contract apps or colored CLI output, see
[inline-display.md](inline-display.md)); with `interactive: true` the app takes over the terminal until the
user quits it. This section gets both to the phone: the stored frame on the tool item, and the live screen
of a running display, which the phone can type into.

### Capability

- `welcome.host.features` includes `"inline"` on hubs that implement this section.
- The app opts in with `"inline"` in `hello.features`. Only such apps get `inline.*` live events; every
  app gets `TranscriptItem.inline` (an old app ignores the unknown field and shows `output` as before).
- Hub → session: `registered` gains `features?: string[]`; `["inline"]` tells the session to send live
  frames. A session never sends them to a hub that did not say so.
- A headless session the hub starts or resumes for an app with `"inline"` gets `PHI_REMOTE_INLINE=1`: it
  offers `inline_display` although it has no terminal, lays frames out for a phone (56 columns by
  default, at most 100 shown), and runs `interactive: true` apps for the phone only.

### The stored frame: `TranscriptItem.inline`

```ts
// On { kind: "tool"; name: "inline_display"; status: "ok" } items, live and in snapshots alike.
inline?: {
  ansi: string;        // rows joined by "\n"; text plus SGR (16/256/truecolor, bold, dim, italic,
                       // underline, inverse, strikethrough) and OSC 8 links only; ≤ 64 KB, whole rows
  rows: number;        // rows in ansi
  cols: number;        // visible width of the widest row (wide characters count 2)
  title?: string;
  truncated?: true;    // rows were dropped to stay within the cap
  interactive?: true;  // the user ran the app interactively before this frame was kept
  frames?: string[];   // an animated Contract (2..24 frames, ≤ 128 KB together), each in the format
  frameMs?: number;    //   of `ansi`, played in a loop every frameMs (50..1000); ansi is the first state
}
```

`output` still carries the plain-text frame the model saw. The app renders `ansi` as a monospace terminal
block scaled to fit the transcript width (no horizontal scrolling), with a full-screen zoom on tap.

### Live screen: `inline.frame` / `inline.end` (`LiveEvent`)

```ts
| { type: "inline.frame";
    toolCallId: string;         // the tool item's toolCallId
    seq: number;                // per display, +1 per frame sent to apps
    cols: number; rows: number; // screen size (1..240 x 1..120)
    lines: [row: number, ansi: string][]; // rows that changed (0-based), each a whole SGR-only row
    full?: true;                // lines holds every row: replace the screen (first frame, resize, keyframe)
    title?: string;
    interactive?: true;         // it takes keys (session.inline.input)
    sizing: "terminal" | "phone"; // "phone": sized by session.inline.input cols/rows; "terminal": the
                                  // user's terminal owns the size, the phone only scales it to fit
    cursor?: [row: number, col: number] } // where to draw a cursor, when the app shows one
| { type: "inline.end"; toolCallId: string }
```

- Frames are the whole screen of a full-screen app, at most 10 per second per display, each at most
  128 KB of JSON: over that the hub strips the colors; still over, it skips the frame and sends the next
  one `full`.
- On `session.subscribe` the hub follows `session.snapshot` with one `full` frame per running display,
  so diffs always apply to a screen the app has. A `seq` gap (or a diff for a display the app does not
  know) → `session.inline.input` with `refresh: true`.
- `inline.end` comes before the tool item turns `ok`; the app then shows `TranscriptItem.inline`.

### Input: `session.inline.input`

```ts
{ t: "session.inline.input", id, sessionId, toolCallId,
  data?: string,                // keys as a terminal sends them, 1..256 chars: "q", "\r" (Enter),
                                // "\x1b" (Esc), "\t", "\x1b[A".."\x1b[D" (arrows), "\x03" (Ctrl+C quits)
  cols?: number, rows?: number, // both or neither: 20..240 x 6..120; resizes a "phone" display
                                // (ignored for "terminal")
  refresh?: true }              // also send this app a full frame now
{ t: "ack", re, ok: true }
// errors: bad_request (nothing to do, bad data or size), not_found (no such running display:
// it ended), session errors as for any forwarded op
```

The hub forwards `data` and the size to the session (session op `inline`, args
`{ toolCallId, data?, cols?, rows? }`, reply `{}`) and answers a `refresh` from its own copy of the screen.

### How phi implements it

- The session runs an interactive app on a pseudo-terminal (the system `script` utility) when a hub with
  `"inline"` is connected, emulates the screen (`extensions/inline-display/vt.ts`), and sends the whole
  screen at most every 100 ms; the hub diffs. In a terminal session the user's terminal still shows the
  app and takes its keys; phone keys go into the same pty. Without a hub, the terminal is handed over
  directly as before.
- An animated Contract (one with `every(ms, action)`) is run on a pty for up to 3 s to capture its
  frames when a phone may see them.

## Draft sync (v1 addition)

Additive to protocol v1. Sessions and hubs after phi 1.4.0-exo.45 implement it. The unsent text in
an interactive session's terminal editor (the "draft") and the phone composer's unsent text are one
buffer: typing in the terminal shows up in the phone's composer within a few hundred milliseconds,
and typing on the phone shows up in the terminal's editor. Text only; images are not synced.

### Capability

- A session that syncs its draft reports `draftSync: true` on its summary. Only interactive terminal
  sessions do: never headless, RPC, print or subagent sessions, and not with `PHI_REMOTE_DRAFT=0` in
  the session's environment.
- `welcome.host.features` includes `"draft"` on hubs that answer `session.draft` (phone -> terminal).
- Terminal -> phone needs no hub support. Older hubs forward live events of unknown types to
  subscribed apps, pass the snapshot's `state` through unchanged and copy unknown summary fields, so
  a new session and a new app mirror the terminal's draft through an older hub too. Without
  `"draft"` in `welcome.host.features` the app is receive-only: it mirrors the terminal and keeps its
  own typing local.

### Fields

```ts
type DraftView = {
  text: string;        // the editor's whole text as it would be submitted (paste markers expanded),
                       // at most 32,000 characters
  rev: number;         // session-process-local, +1 on every change from either side
  origin: "tui" | "app";
  deviceId?: string;   // origin "app": the device that set it (filled by the hub, never by the app)
  clientRev?: number;  // origin "app": the session.draft clientRev that produced this rev
  at: number;          // epoch ms of the change (session host clock)
  tooLong?: true;      // the terminal's draft is over 32,000 characters; text is the last one synced
};
type SessionSummary = { /* existing fields, plus: */ draftSync?: true };
type LiveState = { /* existing fields, plus: */ draft?: DraftView }; // snapshot reply only
type LiveEvent = /* existing members, plus: */ | { type: "draft"; draft: DraftView };
```

The draft text is never on a summary (summaries go to every app). It rides on the `snapshot`
reply's `state` and on `draft` live events, which go only to apps subscribed to that session. A
`state` live event never carries `draft`.

### Requests

```ts
// The composer's text. baseRev: the last rev this app saw. clientRev: the app's own counter.
{ t: "session.draft", id, sessionId, text: string, baseRev: number, clientRev: number }
{ t: "ack", re, ok: true, applied: boolean, draft: DraftView } // draft: the session's draft after it
// errors: bad_request (text not a string or over 32,000 characters, baseRev / clientRev not integers
// >= 0, a session without draftSync, a subagent session), not_found (no such live session),
// busy (the session is being transferred), session_offline
```

The hub forwards it to the session as op `draft` with args `{ text, baseRev, clientRev, deviceId }`,
`deviceId` being the device that authenticated the connection. Drafts never go through the relay
mailbox; they are live only.

### Semantics

- **Terminal changes.** Every change of the editor (typing, paste, history, Ctrl+C, Escape putting
  the queue back, Enter clearing it) is a new rev with origin `tui`. The first change goes out at
  once; after that at most one `draft` event per 80 ms, and the last one always carries the final
  text. Submitting with Enter empties the editor, so a `""` draft follows.
- **Phone changes and conflicts.** The session applies a `session.draft` only if nothing else changed
  the draft since the phone's `baseRev`: it applies iff `baseRev` is at least the rev of the last
  change not made by that device. Example: the phone has seen rev 5 and sends "a" and then "ab",
  both with `baseRev: 5`; both apply (revs 6 and 7), because the only changes since 5 are its own.
  If the terminal typed in between (rev 6), "ab" loses: the ack says `applied: false` and carries
  the terminal's draft, which the phone adopts. The terminal wins races, so typing on both sides at
  once never loses the terminal's text.
- **Applying.** The editor gets the text with the cursor at the end, the rev goes up, and a `draft`
  event with origin `app`, `deviceId` and `clientRev` goes out at once (before the ack). The app
  recognizes its own text by `deviceId` and `clientRev` and only advances its rev. Text equal to the
  current draft is acked `applied: true` with no new rev and no event.
- **Too long.** A terminal draft over 32,000 characters is not synced: the session reports the last
  synced text with `tooLong: true` and refuses phone updates (`applied: false`) until the draft is
  short again.
- **Prompts.** When a phone `session.prompt` arrives whose trimmed text equals the trimmed draft,
  the session empties the editor (the phone sent what both sides were typing); the `""` draft
  follows as a terminal change.
- **Snapshots.** Right after answering a `snapshot`, the session sends one `draft` event with its
  current draft, so a new subscriber gets it even through a hub that dropped `state.draft`. The hub
  keeps the last `draft` event per session and fills `state.draft` in when a snapshot lacks it; it
  forgets it when the session goes away.
- **Not activity.** A `draft` event does not change `lastActivityAt`, sends no `session.upsert`,
  never sends a push and is never part of the transcript.
- **Session replacement.** After `/new`, `/resume` or `/fork` the new session starts from the
  editor's current text; revs continue from the same process counter.

## Heliograph relay and mailbox (addition)

The relay path and the mailbox are specified in the Heliograph contract,
`Exowatt-Labs/heliograph` `docs/PROTOCOL.md` (v1): §2 identities, §4 the hub's links, §5 phone
streams, §6 end-to-end encryption (Noise NK live channel, Noise N sealed mail, framing) and §7 the
additions to this protocol. The hub side lives in `src/remote/relay/` (the `proto/` module there is
a byte-identical copy of the contract's `proto/src`). Summary of what changes here:

- **Transport.** A phone stream through the relay is end-to-end encrypted (Noise
  `NK_25519_ChaChaPoly_SHA256`, prologue `heliograph/1:<hubId>`); inside it, every logical message
  is one JSON frame of this protocol. The hub hands the stream to the same connection handler as
  `/v1/ws`: same `hello` deadline and token check, same 4401 / 4426 closes, same limits and frames.
  The relay maps the hub's close code onto the phone's WebSocket. A stream whose Noise handshake
  fails (the phone has a stale or wrong hub key) is closed with 4500 "handshake failed", the code
  the app uses for an end-to-end crypto failure.
- **`welcome`**: `host.features` adds `"relay"` and `"mail"` when the hub has Heliograph on, and
  `relay: { hubKey, phoneKey, urls: string[], person }` (base64url keys; `urls` personal first) is
  sent after a successful `hello` only, over either path. A phone paired before Heliograph picks
  it up on its next connection. `host.urls` lists the hub's phone-reachable (Tailscale) URLs, as
  `phi remote pair` shows them, so a phone paired through the relay alone learns them.
- **Pairing over the relay**: before `hello` the phone may send
  `{ t: "pair", id?, code, deviceName?, platform? }`; the hub answers
  `{ t: "paired", re?, deviceId, token, hubId, name }` or
  `{ t: "error", re?, code: "invalid_code" | "rate_limited", message }` with `POST /v1/pair`
  semantics and limits (5 attempts/min per phone address as the relay reports it). The stream stays
  open and gets a fresh `hello` deadline.
- **Pairing link v2**:
  `phiremote://pair?v=2&code=…&name=…&hubId=…&pk=<hub public key>&rk=<relay key>&relay=<url>&relay=<url>&url=<one Tailscale url>`,
  at most 320 characters (the hub shortens the name, then drops relay URLs after the first, and
  only then the Tailscale URL to fit). `url` is absent when the hub has no phone-reachable
  address; such a link pairs through the relay only.
- **Mail** (relay → hub `{t:"mail", items}`): each item is a sealed
  `{ v: 1, id, deviceId, token, createdAt, expiresAt, frame }` with `frame` one of
  `session.prompt`, `session.spawn`, `session.resume`. The hub checks `id`, the device token (as at
  `hello`) and `expiresAt`, runs the frame through the normal handlers (a prompt's `clientId`
  defaults to the mail id) and acks `delivered` (`detail` = session id) or `rejected` (`detail`:
  `undecryptable`, `bad_payload`, `bad_id`, `expired`, `bad_token`, `bad_frame`,
  `session_offline`, `interrupted`, `timeout`, or the handler's error code such as `bad_request`,
  `forbidden`, `busy`). Ids are kept 7 days in `mail-seen.json`; a re-delivered id is acked with its
  first outcome and never runs twice. A prompt also runs once when the app sent it live and mailed
  it (its live ack was late): a mailed prompt whose id was already a live `clientId` is acked
  `delivered` without running, and a live prompt whose `clientId` already ran (or is running) as
  mail is acked without being forwarded. Mail is pushed as soon as a link comes up, so right after
  a hub start a mailed prompt waits up to 10 s for its session to re-register before it is
  rejected `session_offline`.
