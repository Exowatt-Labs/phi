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
- `injectInstructions`: whether `initialize` instructions from a server are
  added to the system prompt (default `true`).

A server entry uses `type: "http"` with `url` and optional `headers` and
`auth`, or `type: "stdio"` with `command`, optional `args`, `env`, and `cwd`.
`type` can be inferred from `url` or `command`. `disabled`, per-server mode and
instruction settings, `timeoutMs` (default 15,000), and `callTimeoutMs`
(default 120,000) are also supported. `servers` is accepted as an alias for
`mcpServers`.

String values may be literal or `$NAME` / `${NAME}` environment references;
`$$` is a literal dollar sign. References resolve when the session starts.
Missing variables are named in the error, never their values.

Keep `mcp.json` mode `600`. It may contain bearer tokens in plaintext, so do
not commit, publish, or paste it. Prefer environment references. The phi hub
refuses `mcp.json`; share wiring only as an `mcp.json.example` with environment
references instead.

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

### Where tokens are stored

phi reuses `mcp-remote`'s layout rather than inventing a second store:
`~/.mcp-auth/mcp-remote-<version>/<md5-of-server-url>_tokens.json` and
`…_client_info.json`, written mode `600` in a `700` directory. An existing
`npx mcp-remote` login is therefore picked up without a new browser round, and a
phi login keeps working if you fall back to `mcp-remote`. `MCP_REMOTE_CONFIG_DIR`
relocates the whole store, as it does for `mcp-remote`; `PHI_MCP_AUTH_DIR`
points phi at one specific directory.

Tokens, authorization codes, and PKCE verifiers are never logged, never written
to the catalog cache, and never included in an error message. To force a fresh
login, delete that server's `_tokens.json` (and `_client_info.json` to also
discard the client) and run `/reload`.

## Startup and connection lifecycle

MCP startup is progressive and nonblocking:

1. phi reads the config and any usable catalog cache.
2. It makes the MCP tools and discovery surface available from the start of the
   session.
3. Server handshakes and catalog refreshes continue in the background.

A slow, offline, or broken server does not hold up the editor or fail the
session. While connections settle, the footer shows live connected/total and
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
`mcp_<server>_<tool>`. Tool names are sanitized and kept within provider name
limits; the server's JSON Schema is used for arguments.

`lazy` is the default. It registers a server's catalog but keeps its tools out
of the model's initial tool list, leaving one discovery tool:

```text
mcp_find_tools({ query: "grafana datasources" })
```

`mcp_find_tools` searches tool names and descriptions, supports an exact tool
name, can restrict the search with `server`, and loads up to five matches by
default (maximum 25). Search, then call the returned tool. Loaded tools stay
active for the rest of the session. `eager` puts all tools from that server in
the initial tool list.

The finder is available before live handshakes finish. It searches a cached or
already-fetched catalog immediately; for a server still connecting, a
server-specific search may wait for that server's catalog or report it as
pending/failed. It never makes whole-session startup wait. An MCP tool call
also waits for its server connection when startup is still in progress. This
keeps startup nonblocking without making a first use race the connection.

## `/mcp` diagnostics

Run `/mcp` to inspect the native runtime. It reports the resolved config path,
top-level defaults, each configured server's connection/cache state, server
identity and protocol when known, total tools, lazy-loaded tools, and any
background error. A server with no tools is different from a server that has
not connected; the diagnostic output keeps those cases visible.

Use `/mcp` after editing configuration, when a server is offline, or when
`mcp_find_tools` returns no match. Use `/reload` to apply configuration changes;
MCP does not silently load a legacy bridge copy or merge credentials from the
cache.
