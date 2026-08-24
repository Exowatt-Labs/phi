# Environment Variables

Pi uses environment variables in three ways:

- Variables such as `PI_OFFLINE` configure the Pi process.
- Pi sets `PI_CODING_AGENT` so child processes can detect that they run inside Pi.
- Commands run by the LLM-callable bash tool receive `PI_*` variables describing the current session.

Provider API-key variables are documented separately in [Providers](providers.md#environment-variables-or-auth-file).

## Process Marker

The CLI and RPC entry points set `PI_CODING_AGENT=true`. Child processes inherit it and can use it to detect that they run inside Pi. It is not session-specific and is not set automatically when Pi is embedded through the SDK.

## Bash Tool Session Environment

Commands run by the bash tool receive the current Pi session state:

| Variable | Description |
|----------|-------------|
| `PI_SESSION_ID` | Current session ID |
| `PI_SESSION_FILE` | Absolute path to the current session JSONL file; unset for ephemeral sessions |
| `PI_PROVIDER` | Currently selected model provider |
| `PI_MODEL` | Currently selected model ID |
| `PI_REASONING_LEVEL` | Current effective reasoning level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` |

The values are resolved when each command starts. Switching models or changing the reasoning level therefore affects the next bash command without restarting Pi. `PI_PROVIDER` and `PI_MODEL` identify the selected Pi model, not a different upstream model that a router may choose internally.

When asked which model or provider is running, inspect these variables instead of inferring the answer from the system prompt:

```bash
printf '%s/%s\n' "$PI_PROVIDER" "$PI_MODEL"
printf 'reasoning=%s session=%s\n' "$PI_REASONING_LEVEL" "$PI_SESSION_ID"
```

The session file can be inspected directly when the session is persistent:

```bash
if [ -n "$PI_SESSION_FILE" ]; then
  tail -n 1 "$PI_SESSION_FILE"
fi
```

These variables are injected into the LLM-callable bash tool. They are not injected into user-entered `!` or `!!` commands.

### Custom Bash Tools

Bash tools created with `createBashTool()` expose the session environment by default when registered with Pi. Injection happens before `spawnHook`, so a hook receives the variables in `ctx.env`:

```typescript
const bashTool = createBashTool(cwd, {
  spawnHook: (ctx) => ({
    ...ctx,
    env: { ...ctx.env, CI: "1" },
  }),
});
```

Disable session metadata independently of the spawn hook:

```typescript
const bashTool = createBashTool(cwd, {
  exposeSessionEnvironment: false,
  spawnHook: (ctx) => ctx,
});
```

When disabled, Pi removes inherited values for these variables so nested Pi processes do not expose stale parent-session metadata.

## Pi Process Configuration

These variables are read by Pi itself:

| Variable | Description |
|----------|-------------|
| `PI_CODING_AGENT_DIR` | Override the config directory; default is `~/.pi/agent` |
| `PI_CODING_AGENT_SESSION_DIR` | Override session storage; overridden by `--session-dir` |
| `PI_PACKAGE_DIR` | Override the package directory, useful for Nix/Guix store paths |
| `PI_OFFLINE` | Disable startup network operations, including update checks, package updates, and install/update telemetry |
| `PI_SKIP_VERSION_CHECK` | Disable the `pi.dev` latest-version request |
| `PI_TELEMETRY` | Override install/update telemetry and provider attribution headers: `1`/`true`/`yes` or `0`/`false`/`no` |
| `PI_CACHE_RETENTION` | Set to `long` for extended provider prompt caching where supported |
| `PI_ANTHROPIC_FALLBACKS` | Server-side refusal fallback for first-party Anthropic API-key requests: `default` (recommended routing, the default), `off`, or a comma-separated chain of up to three model ids. On a safety-classifier decline the API retries the same request on the fallback model within the same stream and applies fallback credit automatically |
| `PI_REFUSAL_FALLBACK_CHAIN` | Override `refusalFallback.chain` for one run: a comma-separated list of `provider/modelId` rungs, or `off` to disable client-side refusal escalation. See [Settings](settings.md#refusal-fallback) |
| `PI_ERROR_FALLBACK_CHAIN` | Override `errorFallback.chain` for one run: a comma-separated list of `provider/modelId` rungs, or `off` to disable provider-outage rerouting. See [Settings](settings.md#error-fallback) |
| `PI_DEBUG_FORCE_REFUSAL` | Treat the next _n_ completed turns as safety-classifier declines, so the refusal ladder can be exercised without writing a violative prompt |
| `PI_MCP_OAUTH_BRIDGE_COMMAND` | Optional executable path/name for the per-session remote MCP OAuth bridge. Requests and responses use bounded protocol-v1 JSON over stdin/stdout; the value is never parsed as a shell command and authorization URLs are never passed as argv. |
| `PI_SHARE_VIEWER_URL` | Override the base URL used by `/share` |
| `PI_HARDWARE_CURSOR` | Set to `1` to show the hardware cursor; see [Terminal setup](terminal-setup.md) |
| `VISUAL`, `EDITOR` | External editor fallback when `externalEditor` is unset |
| `HTTP_PROXY`, `HTTPS_PROXY` | Proxy outbound HTTP requests |

Provider credentials such as `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and cloud-provider configuration are listed in [Providers](providers.md#environment-variables-or-auth-file).

### Remote MCP OAuth bridge

When `PI_MCP_OAUTH_BRIDGE_COMMAND` is set, each MCP manager/session creates its
own command-backed host integration. The executable receives one JSON request
for `prepare`, `open`, or `close` on stdin and must return one bounded JSON
response on stdout. It has no configured arguments and is not invoked through a
shell. The host may return only an exact `http://` loopback
`/oauth/callback` URI; phi keeps that URI unchanged for registration,
authorization, and token exchange.

The host receives the complete authorization URL only in the bounded `open`
payload. It controls callback reachability and workstation-browser
presentation; phi continues to own the callback listener, state/PKCE checks,
token exchange, token storage, and cross-process login lock. Host protocol and
command failures are redacted before they reach MCP diagnostics.

The protocol-v1 lifecycle uses a client-generated UUID `requestId`: `prepare`
includes it, `ready` echoes it and returns `leaseId`, `redirectUri`, and a
relative `expiresInMs` no greater than five minutes, and `close` includes the
request ID plus an optional valid lease ID and outcome. The wire contract never
uses an absolute expiry, avoiding clock-skew dependence. A malformed or failed
`ready` response receives a bounded best-effort `close` by request ID before phi
reports the validation error.

With no variable set, standalone phi uses its existing local browser flow. An
explicit `auth.browser: false` in `mcp.json` remains authoritative even when a
host is configured. A remote callback host is inside the SSH target's trust
boundary and can observe the phi process and its local MCP token store.
