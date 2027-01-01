# MCP in phi

phi has a native Model Context Protocol (MCP) runtime. It is part of the phi
binary: do not install an MCP package or a second `mcp-bridge` extension.

The runtime reads the machine-local configuration at
`~/.pi/agent/mcp.json`. `PHI_MCP_CONFIG` may point to another file for testing.
If the file is absent, phi starts normally with no MCP servers.

## Configuration

The shape follows Claude Code's `mcpServers` block. A minimal configuration is:

```json
{
  "toolMode": "lazy",
  "injectInstructions": true,
  "mcpServers": {
    "feads": {
      "type": "http",
      "url": "https://feads.apps.exowatt.com/mcp",
      "headers": { "Authorization": "Bearer ${FEADS_TOKEN}" }
    },
    "grafana": {
      "type": "stdio",
      "command": "uvx",
      "args": ["mcp-grafana", "-t", "stdio"],
      "env": {
        "GRAFANA_URL": "$GRAFANA_URL",
        "GRAFANA_SERVICE_ACCOUNT_TOKEN": "$GRAFANA_TOKEN"
      },
      "toolMode": "eager"
    }
  }
}
```

Top-level defaults apply to every server and can be overridden per entry:

- `toolMode`: `"lazy"` (default) or `"eager"`.
- `injectInstructions`: whether a server's `initialize` instructions reach the
  model (default `true`). An eager server's instructions are in the system
  prompt; a lazy server's arrive in the `find_mcp_tools` result that first loads
  one of its tools and join the system prompt from the next turn, so unused
  servers add nothing to the prompt prefix. A lazy server with `eagerTools`
  has tools in the list from the start, so its instructions are in the system
  prompt from the first turn.

A server entry uses `type: "http"` with `url` and optional `headers` and
`auth`, or `type: "stdio"` with `command`, optional `args`, `env`, and `cwd`.
`type` can be inferred from `url` or `command`. `disabled`, per-server mode and
instruction settings, `eagerTools` (see below), `timeoutMs` (default 15,000),
and `callTimeoutMs` (default 120,000) are also supported. `timeoutMs` remains
the ordinary MCP network request bound; it does not control how long phi waits
for human OAuth consent. `servers` is accepted as an alias for `mcpServers`.

String values may be literal or `$NAME` / `${NAME}` environment references;
`$$` is a literal dollar sign. References resolve when the session starts.
Missing variables are named in the error, never their values.

Keep `mcp.json` mode `600`. It may contain bearer tokens in plaintext, so do
not commit, publish, or paste it. Prefer environment references. The phi hub
refuses `mcp.json`; share wiring only as an `mcp.json.example` with environment
references instead.

### Project enablement

A trusted project can choose which **already configured** global servers to use
without copying endpoints or credentials. In the directory where phi starts,
create `.pi/mcp.json` containing only boolean enablement decisions:

```json
{
  "mcpServers": {
    "feads": true,
    "fetch": true,
    "grafana": false
  }
}
```

Listed names override both the global `disabled` flag and the machine's
`mcp-enablement-v1.json` sidecar; omitted names retain their global effective
state. `true` can enable a globally disabled server, but **cannot** create a
server not present in the global config. Unknown names, non-boolean values,
extra top-level keys, and malformed JSON reject the *whole* project overlay
with a warning; global enablement remains intact. Project files are ignored
when the project is not trusted. This file contains no transport or secret
configuration, so it is safe to commit with a project when the chosen server
names are not sensitive.

The overlay is read at session start and on `/reload`. The interactive `/mcp`
manager shows effective state, but refuses Enable/Disable for names fixed by
the project overlay: edit `.pi/mcp.json` instead. `phi mcp status`, `enable`,
and `disable` remain machine-global control commands and do not read or write
project files. This keeps host control independent of the current shell's
working directory.

### Web access: fetch and web search

Web access is documented here as the single source of truth. The
`exowatt/phi-first-run-setup` hub skill carries the setup workflow and links here
rather than bundling another copy.

- **Search: the built-in `search_web` tool.** Every phi session has it; there is
  nothing to install or configure. It finds URLs and current information and
  returns a numbered list (title, URL, date, short snippet) with a line naming the
  backend that answered. Parameters: `query`, `count` (1-20, default 8), and an
  optional `site` domain filter. It is not named `web_search` because the gateway
  hides a client tool of that name from Claude models.
- **Reading pages: the `fetch` MCP server**, the official Model Context Protocol
  reference server, retrieves a known URL as Markdown. Its `fetch` tool supports
  pagination through `start_index`.

#### How `search_web` works

1. **Company gateway (primary).** `search_web` calls the LiteLLM gateway's
   `brave-search` search tool (`POST https://llm.dev.exowatt.com/v1/search/brave-search`)
   with your own `exowatt` virtual key, the same key phi already uses for
   `exowatt/*` models (`/login`, or `auth.json`). The gateway holds the company
   Brave Search API key, so usage is attributed per user and nobody needs a
   personal Brave account. A `baseUrl` override on the `exowatt` provider is
   respected. `GET /v1/search/tools` on the gateway lists the search tools your
   key may call.
2. **Exa (fallback).** When you have no `exowatt` key, or the gateway call fails,
   times out (15 s) or finds nothing, `search_web` asks Exa's keyless hosted MCP
   endpoint (`https://mcp.exa.ai/mcp`, 20 s timeout) instead and says why in its
   output. The gateway key is never sent to Exa. When both fail, the tool error
   names both causes.

Privacy: gateway queries go to Brave through the company account (Brave operates
its own independent index and documents narrow, DPA-governed uses of API data;
Zero Data Retention is an enterprise contract option, so do not assume it). The
Exa fallback is a **public, unauthenticated endpoint with no ZDR**. Either way,
never put secrets, credentials, export-controlled data, or other sensitive
internal text in a search query.

Disable the tool with `-builtin:web-search` in the `extensions` setting (user or
project `settings.json`); `+builtin:web-search` in a project re-enables it.

#### `fetch` setup

Add this entry to `mcpServers` (credential-free):

```json
{
  "fetch": {
    "type": "stdio",
    "command": "uvx",
    "args": ["mcp-server-fetch"],
    "toolMode": "lazy",
    "injectInstructions": false
  }
}
```

After restarting, verify from a scratch directory:

```text
search_web({ query: "phi coding agent Exowatt", count: 3 })
find_mcp_tools({ server: "fetch", query: "fetch" })
mcp__fetch__fetch({ url: "https://phi.docs.exowatt.com/" })
```

The first call should return ranked results ending in a `Search backend:` line;
the third should return Markdown from the phi docs.

#### Retired: the personal `brave-search` MCP server

The per-developer `brave-search` MCP server (`@brave/brave-search-mcp-server`)
and personal `BRAVE_API_KEY` are retired: the free per-developer credits ran out
and searches started failing with HTTP 402. If you set it up, remove the
`brave-search` entry from `~/.pi/agent/mcp.json`, remove the `BRAVE_API_KEY`
line from `~/.pi/agent/phi.env.op` (and from the allowlist in
`~/.pi/agent/phi-env-gen.sh`), and re-run the generator. Your personal 1Password
item can be archived.

## OAuth for HTTP servers

phi speaks OAuth natively. An HTTP server that answers `401` is not a failed
server: phi reads the `WWW-Authenticate` challenge, discovers the authorization
server, obtains a token, and retries the request once. There is nothing to
install and no `mcp-remote` subprocess to supervise.

Most entries need no `auth` key at all:

```json
{
  "mcpServers": {
    "monday": { "type": "http", "url": "https://mcp.monday.com/mcp" }
  }
}
```

OAuth is the default for an HTTP entry, but it costs nothing until a server
actually challenges: no discovery request, no file read, no browser. An entry
that sets its own `Authorization` header defaults to `auth: "none"` instead, so
a static bearer token keeps working exactly as before and is never replaced by
a login.

How phi gets a token, in the order it tries:

1. **A cached access token**, if one is stored for that exact server URL.
2. **A silent refresh** (`grant_type=refresh_token`) when the cached token is
   expired or rejected. This is the normal path, it makes one POST, it opens no
   browser, and it binds no socket — which is what lets many concurrent phi
   sessions share one login.
3. **A browser login** (authorization code + PKCE `S256`) only when there is no
   usable refresh token. phi registers a client dynamically if the
   authorization server supports it, opens the authorization URL, and listens on
   an **ephemeral** loopback port for the callback. Concurrent sessions
   serialize: one opens a browser tab, the rest wait for its tokens and reuse
   them.

### Discovery, and the `resource` indicator

phi reads the protected-resource document (RFC 9728) first — from the challenge's
own `resource_metadata` pointer, then `/.well-known/oauth-protected-resource`
with and without the endpoint's path. Plenty of servers 404 all three, which is
fine and costs one request; where it exists it decides two things:

- **Which authorization server to use.** `authorization_servers[0]` wins over
  anything derived from the MCP URL's own origin. Monday needs this: it serves an
  authorization-server document on `mcp.monday.com` whose token endpoint does not
  know the clients its real authorization server (`auth.monday.com`) registers.
- **The RFC 8707 `resource` to name** in the authorization request and in every
  grant, including silent refreshes. Monday's authorization endpoint refuses a
  request without it outright ("resource parameter is required"), and audience-
  bound tokens need it on refresh too. phi sends the published `resource` when it
  covers the endpoint being called, otherwise the endpoint URL itself; with no
  protected-resource document the parameter is **omitted entirely** rather than
  guessed, so a server predating RFC 8707 sees exactly what it saw before.

Authorization-server metadata is then read at `/.well-known/oauth-authorization-server`,
then the OpenID variants, and finally the endpoints the MCP spec assumes. For an
issuer somebody *declared* — from a protected-resource document or from
`auth.authorizationServer` — the RFC 8414 path-scoped location is tried before the
origin-level one, because an issuer with a path means the two are different
documents: Atlassian's tenant-scoped document is the only one that names its
`registration_endpoint`. For a URL merely derived from the MCP endpoint, origin
first, since that is what most deployments serve.

Scope precedence is `auth.scope`, then the protected resource's
`scopes_supported`, then the authorization server's own list.

`auth` accepts a shorthand or an object:

| Value | Meaning |
| --- | --- |
| omitted | OAuth on a 401, unless the entry sets an `Authorization` header |
| `"none"` | Never authenticate; a 401 is an error, as before |
| `"oauth"` | Force OAuth even alongside a configured `Authorization` header |
| `{ … }` | OAuth with the fields below |

Object fields, all optional:

- `clientId` / `clientSecret`: use a pre-registered client instead of dynamic
  registration.
- `scope`: override the scope from the registered client or server metadata.
- `authorizationServer`: an issuer or a metadata URL, for a server whose
  authorization server cannot be discovered.
- `browser`: set `false` to keep a session silent — it will refresh a stored
  login but never open a browser. Useful for CI and headless runs.
- `browserTimeoutMs`: how long an unfinished browser login is waited for before
  the flow gives up. Defaults to 30 minutes; a shorter value stops startup looking
  hung on a server whose login you usually ignore. This is the human-authorization
  window and is separate from the ordinary MCP `timeoutMs` network bound.
- `lockWaitTimeoutMs`: upper bound on waiting for *another* phi session's browser
  login for the same server to finish. Five minutes by default.

Both accept a positive number of milliseconds — also spelled
`browser_timeout_ms` / `lock_wait_timeout_ms`, like the other `auth` fields — and
a non-positive value warns and keeps the default:

```json
{
  "mcpServers": {
    "zip": {
      "type": "http",
      "url": "https://mcp-us-c-001.zip.com/mcp",
      "auth": { "browserTimeoutMs": 30000, "lockWaitTimeoutMs": 30000 }
    }
  }
}
```

### Remote OAuth from an SSH terminal

Forca-managed SSH sessions can set `PI_MCP_OAUTH_BRIDGE_COMMAND` to one
executable path/name. phi then creates a host integration per MCP
manager/session and sends protocol-v1 JSON requests over stdin/stdout:

- `prepare` runs after phi's remote loopback callback listener is live and
  returns a short-lived lease plus an exact `http://` loopback
  `/oauth/callback` URI.
- `open` receives the complete authorization URL only in the bounded stdin
  payload; it is never a shell command, terminal escape, or argv value. Its
  command-host wait is bounded to 30 minutes so the helper can cover the human
  consent window.
- `close` runs in `finally` before phi closes the callback listener and releases
  the cross-process login lock.

Protocol-v1 lifecycle messages are exact bounded JSON objects. `prepare` sends
`{schema: 1, op: "prepare", requestId, serverName, remotePort, path,
preferredRedirectUri?}`, where `requestId` is a client-generated UUID. A
successful `ready` response echoes that ID and returns `leaseId`, `redirectUri`,
and `expiresInMs`; the relative TTL is a positive integer no greater than 30
minutes. `close` sends `{schema: 1, op: "close", requestId, leaseId?, outcome}`.
phi maps a valid lease ID back to its prepare request ID for normal close. If a
ready response is failed or malformed, phi makes one bounded best-effort close
using the known request ID, even when the response's lease ID is missing,
overlong, or contains control characters. No absolute expiry is sent over the
wire, so the lifecycle does not depend on workstation/SSH-host clock skew.

The returned URI is used unchanged for dynamic registration, authorization, and
token exchange. A cached OAuth client is reused only when its declared
`redirect_uris` includes that URI. A configured client with no declared redirect
list keeps the existing server-side validation behaviour. If the environment
variable is absent, standalone phi uses its existing local browser flow.

The host controls callback forwarding and workstation-browser presentation;
phi retains state and PKCE validation, token exchange, token storage, and login
serialization. Bridge responses and failures are bounded and redacted. An
explicit `auth.browser: false` always suppresses browser/host login, including
when the host variable is present. Desktop hosts that can present phi's local
browser flow may instead set `PHI_MCP_BROWSER_AUTH=1` (also `true` or `yes`).
The precedence is: per-server `auth.browser`, then interactive TUI, remote OAuth
host, or `PHI_MCP_BROWSER_AUTH`; explicit `false` is therefore always a veto.
On Linux, `PHI_MCP_BROWSER_AUTH` only counts when `DISPLAY` or `WAYLAND_DISPLAY`
is set: a host's server on a headless VM has no browser to open. Without a way
to sign in, a server with no usable credential fails at once with
``run `phi mcp login <server>` in a terminal``, before discovery, the login lock,
or a callback socket; a stored refresh token still renews silently. A failed
server is skipped by `find_mcp_tools` for the rest of the session (`/mcp
reconnect` retries it).
The SSH host already runs phi and owns its MCP token store, so the bridge does
not add protection from a compromised SSH host. Forca's complete wire, lifecycle, compatibility, and redacted-diagnostics
contract is maintained in
[`docs/forca/remote-mcp-oauth.md`](https://github.com/Exowatt-Labs/forca/blob/main/docs/forca/remote-mcp-oauth.md);
this page documents only phi's engine boundary.

### Where tokens are stored

phi reuses `mcp-remote`'s layout rather than inventing a second store:
`~/.mcp-auth/mcp-remote-<version>/<md5-of-server-url>_tokens.json` and
`…_client_info.json`, written mode `600` in a `700` directory. An existing
`npx mcp-remote` login is therefore picked up without a new browser round, and a
phi login keeps working if you fall back to `mcp-remote`. `MCP_REMOTE_CONFIG_DIR`
relocates the whole store, as it does for `mcp-remote`; `PHI_MCP_AUTH_DIR`
points phi at one specific directory.

Tokens, authorization codes, and PKCE verifiers are never logged, never written
to the catalog cache, and never included in an error message. `phi mcp logout
<server>` removes only the selected server's token file; it preserves the OAuth
client registration and every other server's credentials.

### The OAuth event log

Every credential transition is appended as one JSON line to
`~/.mcp-auth/oauth-events.jsonl` (mode `600`, rotated to `.1` at 4 MB). This is
the only durable record of *why* a login happened: renewals, adoptions of
another process's tokens, refusals, discards, lock waits, and browser logins all
look identical from the outside once the session that emitted the notice is
gone, and with many phi processes sharing one credential store the ordering
**across** processes is the diagnosis.

Each line carries the timestamp, the pid, the server, a fingerprint of the
credential-store key and the directory the process actually resolved to, the OAuth error code and HTTP
status of a failure, token expiry, and — crucially — 12-hex-character
fingerprints of the access and refresh tokens. A fingerprint is a truncated
HMAC-SHA-256 under a machine-local key (`oauth-events.jsonl.key`, mode `600`,
created once): it cannot reconstruct a credential, and without the key file it
cannot even be checked against a guessed one, which matters for any issuer whose
tokens are short enough to enumerate. It is stable across processes on the
machine, so `refresh.ok (rotated -> …)` in one pid followed by `refresh.failed`
in another that presented the superseded fingerprint is readable as exactly what
it is.

No token, code, verifier, or client secret is ever written. Recorded URLs are
reduced to their **origin** — not merely stripped of query and fragment —
because a server configured as `https://host/mcp/<token>` carries a bearer in
its path. The credential-store key is itself a digest of that URL, so it is
fingerprinted too — it still answers the question it is there for, which is
whether two processes resolved to the same credential file. The log's permissions are re-asserted on every write, so a file that
already existed with looser permissions is tightened rather than trusted.

Read it with `phi mcp events`; set `PHI_MCP_AUTH_LOG` to relocate the file, or
to `off` to disable recording.

## Host control commands

Desktop hosts and scripts can inspect and control MCP without starting an agent
session:

```bash
phi mcp status [--json] [--probe] [--timeout-ms N]
phi mcp login <server> [--json] [--timeout-ms N]
phi mcp logout <server> [--json]
phi mcp enable <server> [--json]
phi mcp disable <server> [--json]
phi mcp events [<server>] [--json] [--limit N] [--since 24h|<ISO timestamp>]
```

`status` is file-only by default: it reads `mcp.json`, the selected server's
credential file, and the cross-process login lock, but performs no network I/O.
Its versioned JSON envelope reports effective enablement and auth mode,
credential validity/expiry, whether user login is needed, whether another
login owns the lock, and `capabilities.enablement: true` when the installed Phi
supports the sidecar-backed `enable` / `disable` control CLI. `--probe` additionally performs the MCP handshake and tool
listing and adds a per-server `probe` result.

Each server row also carries `configError` and `missingEnv`. `configError` is
the sanitized reason the entry failed to load — a parse error, or a `$VAR` /
`${VAR}` reference whose variable is unset — and is `null` when the entry
loaded. `missingEnv` lists every unset variable the entry references (names
only, never values; `[]` when none), so a single relaunch can fix all of them.
The text output replaces the trailing `ready` with
`config error: missing $SLACK_USER_TOKEN` (comma-joined when several) or
`config error: <reason>` for a non-environment failure. Because status is
file-only, a config error means phi **dropped the server at load** — it says
nothing about whether the remote is up. Fix the environment and relaunch phi:
`/reload` re-reads `mcp.json` but does not re-exec the process, so a variable
added mid-session stays invisible to it.

`login` is an explicit interactive action. It forces browser authorization even
outside the TUI and even when the ambient host opt-in is absent, while still
reusing a valid access token or silently refreshing a usable refresh token. The
normal cross-process OAuth lock prevents duplicate browser tabs. `logout` is
server-scoped. `enable` and `disable` persist effective state through the same
locked, fingerprinted sidecar as the interactive manager; they never mutate
`mcp.json`, and they honor `PHI_MCP_CONFIG`. Server names are matched
case-insensitively and output preserves the configured name. JSON failures exit
nonzero and print `{"error":"..."}`.

`events` reads the OAuth event log described above and performs no network I/O.
It returns the most recent events last (50 by default), optionally narrowed to
one server, to a count with `--limit`, or to a window with `--since` — which
accepts a duration (`90m`, `24h`, `7d`) or an absolute ISO 8601 timestamp, and
rejects locale-dependent forms like `09/13/2026` whose meaning varies by
platform. `--limit` and `--since` are rejected on the other subcommands rather
than silently ignored. Both the
current log and one rotated generation are read, so a rotation inside the window
under investigation does not hide half of it. The JSON envelope reports
`logPath: null` when recording is switched off, which is itself the answer to
"why is it empty".

## Startup and connection lifecycle

MCP startup is progressive and nonblocking:

1. phi reads the config and any usable catalog cache.
2. It makes the MCP tools and discovery surface available from the start of the
   session.
3. Server handshakes and catalog refreshes continue in the background.

A slow, offline, or broken server does not hold up the editor or fail the
session. The first prompt waits at most 3 seconds for uncached instructions from
eager servers and lazy servers with `eagerTools`
(`PHI_MCP_INSTRUCTIONS_WAIT_MS` overrides this in milliseconds; `0` skips the
wait). Connections keep running past that deadline; instructions from servers
that connect later are included from the next turn onward. Session switches
abort old connections and close their clients in the background, so OAuth
recovery or a slow stdio shutdown cannot hold up the switch. While connections
settle, the footer shows live connected/total and
unavailable counts. When all servers finish, phi posts a checkmarked ready
notification or a warning summary and leaves the final status visible. Other
servers and normal phi tools continue to work. `/mcp` is the authoritative
diagnostic view, including in sessions where notifications are unavailable.

Connections are session-scoped. `/reload` closes the old MCP connections,
re-reads `mcp.json`, and starts the new runtime; a fresh phi process does the
same at session start.

The old external bridge is not a second implementation. phi ignores legacy
`mcp-bridge` copies in the managed extension locations, including
`~/.pi/agent/extensions/mcp-bridge` and matching hub-installed bridge paths.
This prevents duplicate registrations and makes the binary runtime the source
of truth.

## Catalog cache

The catalog cache is an optimization, not a credential store:

- Location: `~/.pi/agent/cache/mcp-catalog-v1.json`.
- TTL: 24 hours. Older, malformed, incompatible, or future-dated entries are
  ignored.
- Contents: server identity and tool names, descriptions, and JSON Schemas.
  It does **not** contain `mcp.json`, resolved environment values, header or
  `env` values, URL credentials, or secret command arguments.
- Cache identity uses a redacted server configuration shape, so changing a
  token value does not put that value into the cache.
- phi creates the cache directory privately and writes the cache file with
  private permissions. Cache read/write failures are best effort and never
  turn a working MCP connection into a startup failure.

A cached catalog can make a tool discoverable before its live server is ready;
it does not pretend that the server is connected. A successful live
`tools/list` replaces the cached catalog. A stale or failed refresh is visible
in `/mcp`. To force a cold catalog, remove the cache file and restart or run
`/reload`.

The catalog and instructions are still server-provided text. Treat an MCP
server as trusted remote code: its descriptions, instructions, and results
enter phi's model context even though credentials are not written to the
catalog cache.

## Finding and using tools

Each connected or cached MCP tool is projected as a phi tool named
`mcp__<server>__<tool>` (the shape Claude Code uses). Tool names are sanitized and kept within provider name
limits; the server's JSON Schema is used for arguments.

`lazy` is the default. It registers a server's catalog but keeps its tools out
of the model's initial tool list, leaving one discovery tool:

```text
find_mcp_tools({ query: "grafana datasources" })
```

`find_mcp_tools` searches tool names and descriptions, supports an exact tool
name, can restrict the search with `server`, and loads up to five matches by
default (maximum 25). Search, then call the returned tool. Loaded tools stay
active for the rest of the session, including later catalog reconciles,
reconnects, turns, and compaction. Phi persists the loaded server/tool
identities in the current session branch, so reload, resume, and process
restart restore them without leaking selections into a different session or
branch. If a transcript contains a call to an MCP tool that is registered but
temporarily inactive, phi reactivates that explicitly opted-in tool and
executes it in the same batch; unselected lazy tools remain withheld and are
not activated by arbitrary names. `eager` puts all tools from that server in
the initial tool list.

A lazy server can also name the few tools that should be in the initial tool
list with `eagerTools`, an array of MCP tool names as the server reports them
(not the `mcp__<server>__` names). Listed tools behave as eager; the rest stay
behind `find_mcp_tools`. This suits a large server whose workflow always starts
with the same handful of tools:

```json
"copper": {
  "type": "http",
  "url": "http://127.0.0.1:<port>/mcp",
  "toolMode": "lazy",
  "eagerTools": ["jev_run", "jev_observe", "jev_extract", "jev_step"]
}
```

`eagerTools` is per server only and applies only in lazy mode; on an eager
server it is ignored with a startup warning. A name that the server's live
catalog does not contain is reported once per session as a warning and
otherwise ignored. Because the preloaded tools can be called without the
finder, the server's injected instructions are in the system prompt from the
first turn rather than arriving with the first finder result, and they name the
preloaded tools so the model knows the rest are behind the finder.

The finder is available before live handshakes finish. It searches a cached or
already-fetched catalog immediately; for a server still connecting, a
server-specific search may wait for that server's catalog or report it as
pending/failed. It never makes whole-session startup wait. An MCP tool call
also waits for its server connection when startup is still in progress. This
keeps startup nonblocking without making a first use race the connection.

### Loading tools and the prompt cache

Tool declarations sit ahead of the conversation in the cached prompt, so declaring
one more tool mid-session rewrites the whole cache. Where the model supports
mid-conversation tool changes natively, phi uses them. Claude models without that
support (for example `exowatt/opus`, which reaches Bedrock through the gateway)
get a fixed tool list instead:

- A `call_loaded_tool` dispatcher is declared from the first request whenever a
  tool that loads other tools is active.
- A loaded tool's name, description and input schema are added as text after the
  result that loaded it, and the model calls it through the dispatcher. Calling it
  by its own name also works.
- phi renames the call before anything else sees it. Hooks, the UI, RPC clients and
  the session file show `mcp__<server>__<tool>` with its own arguments.
- A lazy server's instructions stay in the finder result and join the system prompt
  once that result is no longer in context, for example after a prune or compaction.
- After a compaction or new context window, loaded tools are declared normally.

Removing or redefining a tool that is in the tool list still rewrites the cache.
Extensions whose tools load other tools opt in with `loadsTools: true` on the tool.

## `/mcp` management

In the interactive TUI, run `/mcp` to open the native MCP manager. It is an
operations surface, not a second configuration editor:

- The main list shows the safe config path, connected/total and tool totals,
  then one compact row per configured server. Each row includes a status glyph
  **and** its plain-text state, total and loaded tool counts, and `lazy` or
  `eager` mode (`lazy + N eager` when the entry lists `eagerTools`).
- Enter opens a server detail/action view. The detail projection contains only
  enablement, runtime state, transport kind, tool mode, instructions yes/no,
  identity and protocol when known, tool totals, and a sanitized issue. It
  deliberately does **not** display endpoint URLs, stdio commands or args,
  headers, environment variables, OAuth data, resolved values, or raw config
  records.
- `View tools` opens an on-demand, searchable and scrollable browser. It shows
  tool names, loaded/not-loaded state, and descriptions. Entering a tool shows
  only its full safe name, load state, and wrapped description; schemas are not
  dumped into the terminal.
- `Reconnect` refreshes one server connection and catalog. `Enable` and
  `Disable` persist session enablement in the sidecar described below. An
  operation shows an in-view working state, suppresses duplicate input, and
  reports success or failure without closing the manager.
- Escape backs from tool detail to the tool list, then server detail, then the
  server list, and finally closes the manager. A missing or empty configuration
  has an explicit empty state with the config path and the close key.

### Status meanings

- `ready` means the live MCP handshake and catalog are available.
- `cached` means a usable catalog was restored before the live connection is
  ready; it is not a claim that the server is currently connected.
- `connecting` means the background handshake is in progress.
- `failed` means the latest connection or catalog attempt failed; the sanitized
  issue is shown in detail.
- `idle` is configured and waiting to start work; `closed` is a stopped runtime.
- `disabled` means the server remains configured but is excluded from this
  session. `invalid` means its entry could not be parsed or interpolated safely.

### Enablement and the sidecar

Enable/Disable never edits `mcp.json`. The effective state is persisted in
`~/.pi/agent/mcp-enablement-v1.json`, a separate mode-`600` sidecar inside the
private agent directory. It stores only a versioned record containing a
server name, a configuration key, a redacted configuration fingerprint, and
`enabled: true|false`; it stores no endpoint, command, arguments, headers,
environment values, OAuth material, or resolved secrets. The sidecar is
atomically replaced under a cross-process lock, so concurrent phi sessions do
not silently overwrite each other's changes.

The configuration key is a SHA-256 digest of the resolved config path, server
name, and redacted fingerprint. The fingerprint preserves transport shape and
non-secret structure while replacing header/env values, auth secrets, URL
credentials/query data, and command-argument values with redactions. Changing
a token does not create a new enablement identity; changing the server's
transport shape or config location does. If the sidecar is absent, malformed,
old-versioned, or unreadable, phi ignores its overrides and uses `mcp.json`
defaults. To change a server's wiring, edit `mcp.json`; an enablement override
is intentionally not a substitute for configuration.

### Direct command grammar

The same controls are available without the TUI:

```text
/mcp status
/mcp reconnect [server|all]
/mcp enable [server|all]
/mcp disable [server|all]
```

Omitting the target applies the action to all configured servers. In a TUI,
`/mcp` with no arguments opens the manager. In non-TUI modes, `/mcp` remains a
text diagnostic notification and the action forms run through the controller;
there is no attempt to render the interactive browser. Invalid grammar is
reported with the usage line rather than being treated as a server name.

`Reconnect` is narrower than `/reload`: it closes and refreshes the selected
live runtime and catalog while leaving the loaded `mcp.json`, sidecar state,
other server sessions, and process untouched. `/reload` closes the MCP runtime,
re-reads `mcp.json` and the enablement sidecar, and starts a new session-wide
runtime. Use `/reload` after changing transport, credentials, tool mode,
instruction injection, or any other configuration field. MCP does not silently
load a legacy bridge copy or merge credentials from the catalog cache.

### Deliberate current limits

The manager is intentionally limited to server diagnostics, enablement,
reconnect, and the tool catalogue. It has no resource browser, prompt browser,
resource subscription controls, or schema editor. Configuration is still
edited in the machine-local `mcp.json`; credentials remain in their existing
private stores and are never made visible by the manager.
