# Feads agent extension

The built-in `feads-agent` extension connects phi subagents to Feads identities and work flares. It is inert unless `FEADS_AGENT_TOKEN` is present in the process environment.

## Environment contract

- `FEADS_AGENT_TOKEN` — the current Feads bearer token. A parent may use it for an opportunistic delegation notice; a child uses its inherited identity for Feads unless another integration supplies a child lease.
- `FEADS_URL` — Feads base URL. Defaults to `https://feads.apps.exowatt.com`.
- `BEADS_ACTOR` — set in a delegated child environment to the actor returned by Feads. The extension does not invent or overwrite it in the parent.
- `FEADS_BOARD` — optional fallback board id when a touched issue does not provide a `board` argument and its id does not contain a usable prefix.

On a parent `subagent_spawn`, the extension starts an opportunistic POST to `/api/agent/delegate` with the run handle and display name, then returns immediately so network latency cannot delay process launch. Because the child process starts immediately, the response is not injected into its environment; the child inherits the parent identity. A failed request logs one warning and does not affect launch.

A child (`PI_SUBAGENT_ID` is set) observes `mcp_feads_*` and `feads_*` tool calls. Issue ids found in `issue_id`, `target_issue`, or `mine` are raised as flares and refreshed every 30 seconds. The timer starts only after the first actual issue touch. Flares are dropped on `session_shutdown`; requests are fire-and-forget with a short timeout. The parent does not synchronously drop child flares at run end: the server TTL is the crash-safe cleanup path, avoiding a parent-side identity/ownership race.

`/no-feads` and `/skill:no-feads` activate the same session-local runtime guard. It suppresses delegation, raises, drops, and heartbeats, and blocks explicit Feads extension/MCP tools. A new session id resets the guard. Subagents still launch normally.

The command registers with `acceptsArgs: false`, so `/no-feads <prompt>` activates the guard and forwards `<prompt>` to the model as a normal user message instead of swallowing it.

## MCP configuration

The Feads HTTP server must use the per-process token rather than a literal bearer. In `mcp.json`, migrate the Feads server headers to:

```json
{
  "Authorization": "Bearer ${FEADS_AGENT_TOKEN}"
}
```

The mcp-bridge resolves `${...}` from each process environment. Consequently, a child authenticates with the token present in its process environment. Do not commit the token or put it in an agent definition.

Without `FEADS_AGENT_TOKEN`, this extension makes no network requests. Feads failures never block agent work; flares are advisory and their absence is safe.
