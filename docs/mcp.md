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

A server entry uses `type: "http"` with `url` and optional `headers`, or
`type: "stdio"` with `command`, optional `args`, `env`, and `cwd`. `type` can
be inferred from `url` or `command`. `disabled`, per-server mode and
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
