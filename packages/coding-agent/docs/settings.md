# Settings

Pi uses JSON settings files with project settings overriding global settings.

| Location | Scope |
|----------|-------|
| `~/.pi/agent/settings.json` | Global (all projects) |
| `.pi/settings.json` | Project (current directory) |

Edit directly or use `/settings` for common options. To save startup model defaults interactively, use `/model` and press Ctrl+S on the desired model. To save the startup thinking level, use `/thinking` and press Ctrl+S.

## Project Trust

On interactive startup, pi asks before trusting a project folder that contains project-local settings, resources, or project `.agents/skills` and has no saved decision for the folder or a parent folder in `~/.pi/agent/trust.json`. Trusting a project allows pi to load `.pi/settings.json` and `.pi` resources, install missing project packages, and execute project extensions.

Non-interactive modes (`-p`, `--mode json`, and `--mode rpc`) do not show a trust prompt. Without an applicable saved trust decision, they use `defaultProjectTrust` from global settings: `ask` (default) and `never` ignore those project resources, while `always` trusts them. Pass `--approve`/`-a` or `--no-approve`/`-na` to override project trust for one run.

If no extension or saved decision applies, `defaultProjectTrust` controls the fallback behavior. Set it to `"ask"`, `"always"`, or `"never"` in `~/.pi/agent/settings.json`, or change it with `/settings`.

`pi config` and package commands use the same project trust flow, except `pi update` never prompts. Pass `--approve` to trust project-local settings for one command or `--no-approve` to ignore them.

Use `/trust` in interactive mode to save a project trust decision for future sessions, including trust for the immediate parent folder. It writes `~/.pi/agent/trust.json` only; the current session is not reloaded, so restart pi for changes to take effect.

## All Settings

### Model & Thinking

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `defaultProvider` | string | - | Startup provider (e.g., `"anthropic"`, `"openai"`; saved with Ctrl+S in `/model`, or edited manually) |
| `defaultModel` | string | - | Startup model ID (saved with Ctrl+S in `/model`, or edited manually) |
| `defaultThinkingLevel` | string | - | Startup thinking level (saved with Ctrl+S in `/thinking`, or edited manually): `"off"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"` |
| `modelThinkingLevels` | object | - | Per-model startup thinking levels keyed by `"provider/modelId"`; configure from `/settings` → Default thinking level per model or edit manually |
| `serviceTier` | string | `"default"` | Processing tier: `"fast"`, `"default"`, OpenAI-only `"flex"`, or `"ultrafast"` (sent verbatim; Amazon Bedrock UltraFast, e.g. GPT-6 Astra). Fast also enables Anthropic fast mode on supported first-party Opus models. |
| `hideThinkingBlock` | boolean | `false` | Hide thinking blocks in output |
| `showCacheMissNotices` | boolean | `false` | Show transcript notices for significant prompt-cache misses, successful cache-warming usage, compaction or branch-summary usage, and provider recovery diagnostics such as dropped Anthropic thinking blocks |
| `thinkingBudgets` | object | - | Custom token budgets per thinking level. Anthropic, Google, and Bedrock use these natively. OpenAI-compatible models use them when `compat.thinkingTokenBudgetField` (or `supportsThinkingTokenBudget`) is set. |
| `cacheWarming` | string | `"streaming"` | Prompt cache-warming mode: `"off"`, `"streaming"`, or `"idle"`. Global setting only. |

#### Cache Warming

Providers drop a prompt cache entry after a period of inactivity, so the first request after a pause pays full input price again. Cache warming re-sends the last request with a one-token output budget shortly before expiry:

- `"off"` disables warming.
- `"streaming"` protects expensive prefixes during long tool executions and stops as soon as the agent settles.
- `"idle"` also considers refreshes while waiting for your next prompt, using a fixed 15% continuation probability measured from real usage.

```json
{
  "cacheWarming": "idle"
}
```

A refresh is sent only when the expected avoided cache-miss cost, minus the cost of the refresh, leaves at least $0.05 of expected savings. Active agent runs use 100% continuation probability. `/session` shows the next decision, continuation probability, expected savings, threshold, and estimated costs. When cache miss notices are enabled, each successful refresh appears in the transcript with its cost; notices identify extension overrides.

Warming stops when the context changes (model switch, compaction, branch navigation). Idle warming stops no later than 30 minutes after the last real provider request; warming during an active agent run stops after 60 minutes. Extensions can override each decision through the [`cache_warming_decision`](extensions.md#cache_warming_decision) event.

Each refresh is billed as a cache read of the full context plus one output token. Usage and cost show up in session totals but never enter model context. Pi schedules candidates at 90% of the cache lifetime while leaving at least ten seconds before expiry.

Warming needs a known cache lifetime for the model and the retention tier the request used (`short`, or `long` with `PI_CACHE_RETENTION=long`). The built-in catalog carries lifetimes for direct Anthropic; custom models and other providers can declare theirs with `promptCache` in `models.json` (see [Prompt Cache Lifetimes](models.md#prompt-cache-lifetimes)). Claude models that use budget-based rather than adaptive thinking are skipped while thinking is on, because Anthropic derives the thinking budget from `max_tokens` and keys the message cache on it, so a one-token request cannot reproduce the entry.

Select **Service tier** in `/settings` to persist the default, or use `--service-tier` for one process. Fast mode has premium pricing; Flex is discounted but can have longer or variable latency. Providers report the tier actually used, and phi uses that response tier for local cost accounting when available.

Use `/fast on`, `/fast off`, or `/fast status` in interactive mode for a session-only choice, restored by `/resume` without changing the default for other sessions. Codex sessions map Phi's `fast` choice to `service_tier: "priority"` on both HTTP and WebSocket requests, as required by the ChatGPT Codex endpoint. GPT-6 Astra, GPT-6.1 Sol, GPT-6 Sol, and GPT-6 Luna support Fast where your account and workspace allow it; account refusals remain visible, and a response downgraded to `default` is recorded at standard speed and price. Local token-cost estimates use the 2× paid-credit rate; included subscription limits can be consumed at a different multiplier. See [OpenAI's Fast availability and billing](https://learn.chatgpt.com/docs/agent-configuration/speed).

Anthropic Fast is available on Claude Opus 5.5, Opus 5, and Opus 4.8 through the Claude API, subject to organization access. Fable, Sonnet, Haiku, and the cloud-provider Claude endpoints do not offer this mode. Phi retries an eligible Fast request at standard speed when capacity or organization access prevents Fast, and reports the fallback. See [Anthropic Fast mode](https://platform.claude.com/docs/en/build-with-claude/fast-mode).

#### thinkingBudgets

```json
{
  "thinkingBudgets": {
    "minimal": 1024,
    "low": 4096,
    "medium": 10240,
    "high": 32768
  }
}
```

### UI & Display

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `theme` | string | `"dark"` | Theme name (`"dark"`, `"light"`, or custom) |
| `externalEditor` | string | `$VISUAL`, then `$EDITOR`, then Notepad on Windows or `nano` elsewhere | Command for Ctrl+G external editor; takes precedence over environment variables |
| `quietStartup` | boolean | `false` | Hide startup header |
| `defaultProjectTrust` | string | `"ask"` | Fallback project trust behavior: `"ask"`, `"always"`, or `"never"`. Global setting only |
| `collapseChangelog` | boolean | `false` | Show condensed changelog after updates |
| `enableInstallTelemetry` | boolean | `true` | Send the anonymous install/update ping and selected provider attribution headers. This does not control update checks |
| `enableAnalytics` | boolean | `false` | Opt-in analytics data sharing. Currently only asked for during the experimental first-time setup (`PI_EXPERIMENTAL=1`) |
| `trackingId` | string | - | Analytics tracking identifier, generated when `enableAnalytics` is turned on |
| `doubleEscapeAction` | string | `"tree"` | Action for double-escape: `"tree"`, `"fork"`, or `"none"` |
| `treeFilterMode` | string | `"default"` | Default filter for `/tree`: `"default"`, `"no-tools"`, `"user-only"`, `"labeled-only"`, `"all"` |
| `editorPaddingX` | number | `0` | Horizontal padding for input editor (0-3) |
| `outputPad` | number | `1` | Horizontal padding for user messages, assistant messages, and thinking (0 or 1) |
| `toolOutputLines` | number | `5` | Output lines shown per tool result while collapsed (0-200). `0` shows only the expand hint. `ctrl+o` always expands to the full output, and this never changes what the model receives |
| `toolDisplay` | string | `"minimal"` | How much of a tool call/result is shown while collapsed. `"minimal"`: intent line plus a one-line summary. `"compact"`: short previews (upstream pi behavior). `"full"`: same as `"compact"` but sessions start expanded. Errors and running calls always keep their output, and `ctrl+o` always expands. See [tool-display.md](tool-display.md) |
| `autocompleteMaxVisible` | number | `5` | Max visible items in autocomplete dropdown (3-20) |
| `showHardwareCursor` | boolean | `false` | Show the terminal cursor while TUI positions it for IME support |
| `tuiMode` | string | `"regular"` | Interactive TUI mode: `"regular"` or experimental `"fullscreen"`. Changes from `/settings` apply immediately; `--tui-mode` overrides this setting at startup. phi ≤ 0.83 wrote this as `uiMode`, which is still read as a fallback |
| `fullscreenExitOutput` | string | `"transcript"` | Fullscreen exit output: `"transcript"` prints the final transcript and resume hint, while `"resume-hint"` restores the previous screen and prints only the resume hint. Has no effect in regular TUI mode |
| `fullscreenScrollbar` | string | `"auto"` | Fullscreen transcript scrollbar: `"auto"` shows it temporarily while scrolling or while the pointer is over its rightmost-column track, `"always"` reserves that column and keeps it visible, and `"hidden"` hides it. Has no effect in regular TUI mode |
| `fullscreenCopyOnSelect` | boolean | `true` | Automatically copy selected text in fullscreen mode. When disabled, selections stay highlighted and `Ctrl+X` copies the active selection |
| `fullscreenWheelScrollLines` | number | `3` | Number of transcript lines moved per mouse-wheel tick in fullscreen TUI (clamped to 1-20). Has no effect in regular TUI mode |

For VS Code, include `--wait` so pi resumes after the editor exits:

```json
{
  "externalEditor": "code --wait"
}
```

### Telemetry and update checks

`enableInstallTelemetry` controls the anonymous install/update ping to `https://pi.dev/api/report-install` and Pi attribution headers for OpenRouter, NVIDIA NIM, and Cloudflare provider requests. Opting out disables both. It does not disable update checks; Pi can still fetch `https://pi.dev/api/latest-version` to look for the latest version.

Set `PI_SKIP_VERSION_CHECK=1` to disable the Pi version update check. Use `--offline` or `PI_OFFLINE=1` to disable all startup network operations described here, including update checks, package update checks, and install/update telemetry.

### Network

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `httpProxy` | string | - | HTTP proxy URL applied as `HTTP_PROXY` and `HTTPS_PROXY`. Global setting only. |

```json
{
  "httpProxy": "http://127.0.0.1:7890"
}
```

### Warnings

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `warnings.anthropicExtraUsage` | boolean | `true` | Show a warning when Anthropic subscription auth may use paid extra usage |

```json
{
  "warnings": {
    "anthropicExtraUsage": false
  }
}
```

### /btw side questions

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `btw.model` | string | current main model | Model for side queries. Any `provider/modelId[:thinking]` ref phi has auth for. Omit to use the current session model (Claude Code parity). |
| `btw.persist` | boolean | `true` | Append completed answers to the TUI transcript as non-context entries. Set `false` for fully ephemeral behaviour. |
| `btw.maxHistory` | number | `20` | Maximum Q&A pairs kept in the in-memory side thread. Oldest pairs are dropped when the cap is reached. Clamped to 1–100. |

```json
{
  "btw": {
    "model": "exowatt/luna",
    "persist": true,
    "maxHistory": 20
  }
}
```

See `docs/btw.md` for full `/btw` documentation.

### Compaction

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `compaction.enabled` | boolean | `true` | Enable auto-compaction |
| `compaction.reserveTokens` | number | `16384` | Tokens reserved for LLM response |
| `compaction.keepRecentTokens` | number | adaptive: max(`20000`, 10% of the effective window) | Recent tokens to keep (not summarized) |
| `compaction.softCeilingTokens` | number | `PI_COMPACTION_SOFT_CEILING_TOKENS`, else `300000` | Caps the context window used for compaction thresholds; `0` uses the raw model window |
| `compaction.model` | string | session model | Summarization model as `provider/modelId[:thinkingLevel]`; when `PI_TUI_MODE=1` (unless `PI_CONTEXT_BUDGET=off`) and unset, Anthropic sessions default to `anthropic/claude-sonnet-5:low` and other providers to `exowatt/sonnet:low` |
| `models.json` model `compaction.softCeilingTokens` | number | global `compaction.softCeilingTokens` | A model entry may set `compaction: { softCeilingTokens }`, which overrides the global `compaction.softCeilingTokens` |
| `compaction.modelOverrides` | object | - | Per-model `reserveTokens` and `keepRecentTokens` overrides keyed by exact `"provider/modelId"` |

```json
{
  "compaction": {
    "enabled": true,
    "reserveTokens": 16384,
    "keepRecentTokens": 20000
  }
}
```

#### Per-model compaction overrides

```json
{
  "compaction": {
    "enabled": true,
    "reserveTokens": 16384,
    "keepRecentTokens": 20000,
    "modelOverrides": {
      "some-provider/big-model": {
        "reserveTokens": 400000
      },
      "local/small-model": {
        "reserveTokens": 2048,
        "keepRecentTokens": 4096
      }
    }
  }
}
```

Keys match exact, case-sensitive `provider/modelId` values, not names or glob patterns. Model IDs may contain slashes (for example, `openrouter/anthropic/claude-sonnet-4`).

Each token setting resolves independently: matching model override → ordinary `compaction` setting → built-in default. In the example, `some-provider/big-model` keeps the ordinary 20000 recent tokens. Token values must be non-negative safe integers. Invalid values in the matching model override produce an error when read; only omitted fields fall back to the ordinary setting. Model override entries must be objects. Invalid ordinary token settings produce an error when read, even if the active model has a valid override. Only omitted ordinary values use built-in defaults. Zero is accepted, but `reserveTokens: 0` leaves no response margin and also sets the summarization output budget to zero.

Global and project settings merge recursively **before** model lookup. A project can override one field for a model without replacing its other fields or other models. A global model-specific value takes precedence over a project-wide fallback; override the same model entry in the project to change it.

`enabled` is not model-specific. The active model's token settings apply to manual compaction, automatic threshold checks (including between assistant turns), and overflow recovery. Switching models takes effect on the next check or compaction. Configure overrides in JSON; `/settings` retains the ordinary auto-compaction toggle.

See [compaction.md](compaction.md) for trigger and summarization behavior.

### Branch Summary

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `branchSummary.reserveTokens` | number | `16384` | Tokens reserved when selecting branch history; output is capped at 4096 tokens |
| `branchSummary.skipPrompt` | boolean | `false` | Skip "Summarize branch?" prompt on `/tree` navigation (defaults to no summary) |

### Retry

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `retry.enabled` | boolean | `true` | Enable automatic agent-level retry on transient errors |
| `retry.maxRetries` | number | `3` | Maximum agent-level retry attempts |
| `retry.baseDelayMs` | number | `2000` | Base delay for agent-level exponential backoff (2s, 4s, 8s) |
| `retry.maxAgentDelayMs` | number | `60000` | Max agent-level retry delay (60s) |
| `retry.provider.timeoutMs` | number | SDK default | Provider/SDK request timeout in milliseconds |
| `retry.provider.maxRetries` | number | `0` | Provider/SDK retry attempts |
| `retry.provider.maxRetryDelayMs` | number | `60000` | Max server-requested delay before failing (60s) |

Agent-level retries use exponential backoff capped by `retry.maxAgentDelayMs`, so long retry runs stay responsive after prolonged outages.

When a provider requests a retry delay longer than `retry.provider.maxRetryDelayMs`, the request fails immediately with an informative error instead of waiting silently. Set it to `0` to disable the limit.

Keep `retry.provider.maxRetries` at `0` unless provider-level retries are explicitly needed. Setting it above `0` can make SDK/provider retries handle out-of-usage-limit errors before Pi sees them, which may block the agent until the provider quota resets in some circumstances.

```json
{
  "retry": {
    "enabled": true,
    "maxRetries": 3,
    "baseDelayMs": 2000,
    "maxAgentDelayMs": 60000,
    "provider": {
      "timeoutMs": 3600000,
      "maxRetries": 0,
      "maxRetryDelayMs": 60000
    }
  }
}
```

### Refusal Fallback

A safety classifier can decline a request outright (Anthropic reports `stop_reason: "refusal"`). That failure is deterministic in the request, so the `retry` budget above cannot clear it — only a different model can. `refusalFallback` is the ladder phi walks when that happens: it drops the declined turn from the context it sends, switches to the next usable model in `chain`, and replays the turn.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `refusalFallback.enabled` | boolean | `true` | Escalate to the next model in `chain` when a safety classifier declines a turn |
| `refusalFallback.chain` | string[] | `[]` | Ordered `"provider/modelId"` rungs, best model first. Rungs that name an unknown model or a provider with no auth are skipped |
| `refusalFallback.sticky` | boolean | `true` | Stay on the model that answered for the rest of the session. `false` restores the head of the chain after each escalated turn |

Unlike Anthropic's server-side `fallbacks` beta (`PI_ANTHROPIC_FALLBACKS`), this is client-side: it crosses providers, and it works on OAuth (subscription) auth, which the beta does not cover. Both can be on — the server-side beta gets first refusal inside the stream, and this ladder catches whatever still comes back declined.

A model that is not in `chain` escalates into it at the head, so the ladder still works from a model you selected ad hoc.

`sticky` defaults to `true` because the content that was declined is still in the conversation, so returning to the head of the chain on the next turn spends a guaranteed refusal per turn. Set it to `false` when the decline was about one specific prompt and you want the preferred model back afterwards.

```json
{
  "refusalFallback": {
    "enabled": true,
    "chain": [
      "anthropic/claude-fable-5",
      "anthropic/claude-opus-5",
      "anthropic/claude-opus-4-5",
      "exowatt/kimi"
    ],
    "sticky": true
  }
}
```

Escalations are visible in the transcript (`Safety classifier declined (cyber) on anthropic/claude-opus-5 — escalating to …`) and recorded in the session as a model change. When every rung has declined, the error surfaces with the list of models that were tried. To exercise the ladder without a violative prompt, run with `PI_DEBUG_FORCE_REFUSAL=2`.

### Error Fallback

The availability sibling of `refusalFallback`: when the provider cannot serve *anyone* — upstream 502/503, connection refused, a gateway `APIConnectionError`, account quota exhausted — the `retry` budget would just re-ask a dead endpoint with backoff. `errorFallback` reroutes the turn to the next usable model in `chain` immediately and replays it. The chain is also tried as a last resort when the retry budget exhausts on any other transient error. Capacity throttling (`overloaded`, rate limits, 429) stays with the retry budget and never triggers a reroute.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `errorFallback.enabled` | boolean | `true` (`false` in RPC mode) | Reroute to the next model in `chain` when the provider is down, unreachable, or out of quota |
| `errorFallback.chain` | string[] | `["anthropic/claude-fable-5", "anthropic/claude-opus-5", "exowatt/claude-opus-5", "exowatt/opus"]` | Ordered `"provider/modelId"` rungs, best model first. Rungs that name an unknown model or a provider with no auth are skipped |
| `errorFallback.sticky` | boolean | `false` | Stay on the fallback model for the rest of the session. `false` restores the original model after each rerouted turn |

A reroute **clamps the thinking level to what the fallback model supports** instead of replaying the level the failed model was running at. Without that, a model whose `thinkingLevelMap` names an effort vocabulary its successor does not share turns a survivable outage into a hard `400 invalid_request_error: Invalid effort level` on the replayed turn. That is exactly how the 2026-09 P3 Code failure went: a session rerouted onto `anthropic/claude-fable-5` at `medium`, and Fable 5 accepts only `low`. Clamping is one of the two halves of that fix — it is only as good as the catalog it clamps against, and the catalog entry for Fable 5 claimed levels the model rejects (corrected in the same change). The level actually in force is reported on the `error_fallback` and `error_fallback_restored` events (`thinkingLevel`), so a host UI can follow it.

In **RPC mode the feature is off unless `errorFallback.enabled` is `true` in the settings file**: the host owns the model picker, and a silent reroute desyncs it — the host keeps labelling turns with the model it thinks is selected while phi serves them from another. Interactive and print mode are unchanged (the human sees the reroute line in the transcript).

`sticky` defaults to `false`: the reroute covers the turn that failed, and the next turn starts from the model the user actually selected. It used to default to `true`, which let one blip during an outage move the rest of a session onto another provider's model — and billing — under the label the user had picked.

The default chain routes to the Anthropic API directly (Fable 5, then Opus 5), with Bedrock Claude Opus through the Exowatt gateway (the `exowatt` provider in `models.json`) as the tail. Anthropic-direct comes first because most sessions' primary already *is* the gateway — during the 2026-08-26 Bedrock Opus 5 outage the old gateway-only default just re-asked the same sick litellm/Bedrock path; `api.anthropic.com` is an independent serving path. Rungs whose provider has no auth on this machine resolve to nothing and are skipped, so with neither Anthropic auth nor the gateway configured the feature is silently inert — no configuration needed either way. `PI_ERROR_FALLBACK_CHAIN` overrides the chain for one run (`off` disables it), mirroring `PI_REFUSAL_FALLBACK_CHAIN`.

Reroutes are visible in the transcript (`exowatt/sol is unavailable — rerouting to anthropic/claude-fable-5 …`) and recorded in the session as a model change; `defaultModel` is deliberately left alone. When every rung is down too, the original error surfaces with the list of models that were tried.

### Message Delivery

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `steeringMode` | string | `"one-at-a-time"` | How steering messages are sent: `"all"` or `"one-at-a-time"` |
| `followUpMode` | string | `"one-at-a-time"` | How follow-up messages are sent: `"all"` or `"one-at-a-time"` |
| `transport` | string | `"auto"` | Preferred transport for providers that support multiple transports: `"sse"`, `"websocket"`, `"websocket-cached"`, or `"auto"` |
| `httpIdleTimeoutMs` | number | `300000` | General HTTP header/body idle timeout in milliseconds. Set to `0` to disable. |
| `streamIdleTimeoutMs` | number | `420000` | Maximum observable raw model-stream inactivity before phi aborts the request and retries it as a transient network failure. Valid range: `0`–`2147483647`; `0` disables it. |
| `websocketConnectTimeoutMs` | number | `15000` | WebSocket connect/open handshake timeout in milliseconds for providers that support WebSocket transports. Set to `0` to disable. |

`streamIdleTimeoutMs` measures raw transport activity, not decoded model output or total request duration. The 420-second default must exceed the LiteLLM gateway's per-attempt `stream_timeout` of 300 seconds (from `proxmox-management`'s `litellm/config.yaml`) with margin because the gateway forwards no keepalives while an upstream model reasons; 420 seconds matches the gateway's `request_timeout`. Lowering it below 300 seconds **will abort valid long-reasoning calls on `exowatt/*` models**. A real `exowatt/terra` probe measured 91.729 seconds to first byte with complete wire silence.

The guard is fail-safe: phi arms it only after a wrapped fetch is invoked or a WebSocket frame hook is installed for that call, rather than from the API id alone. This lets Anthropic `ping` events and OpenAI-compatible `: ping` comment frames reset the timer even when the parser discards them, while custom implementations that ignore the raw wrapper stay unguarded. A path whose SDK exposes only decoded items remains unguarded rather than risking a false abort during legitimate hidden keepalive traffic.

| Built-in API | Idle guard | Observed activity |
|---|---|---|
| `anthropic-messages` | Enabled | Raw fetch response-body bytes |
| `azure-openai-responses` | Enabled | Raw fetch response-body bytes |
| `mistral-conversations` | Enabled | Raw fetch response-body bytes |
| `openai-completions` | Enabled | Raw fetch response-body bytes |
| `openai-responses` | Enabled | Raw fetch response-body bytes |
| `pi-messages` | Enabled | Raw fetch response-body bytes |
| `openai-codex-responses` | Enabled | Raw fetch response-body bytes or raw WebSocket frames |
| `google-generative-ai` | Disabled | Pinned Google SDK exposes only decoded stream items |
| `google-vertex` | Disabled | Pinned Google SDK exposes only decoded stream items |
| `bedrock-converse-stream` | Disabled | Native AWS event-stream SDK exposes only modeled events |
| Custom/unrecognized API ids | Disabled | No declared raw-transport capability |
| Custom implementation under a built-in API id | Conditional | Arms only after that call invokes the wrapped fetch or installs the raw WebSocket frame hook |

The Exowatt Bedrock Mantle gateway uses the raw-byte OpenAI/Anthropic-compatible path, not native `bedrock-converse-stream`. The resulting `StreamIdleTimeoutError` names the provider, model, and idle duration and enters the normal retry budget. The same resolved setting applies to main turns, `/btw`, `ctx.llm.sideQuestion`, interactive, print, JSON, and RPC calls. The subagent stall watchdog's stream hard-kill threshold is `max(15m, 3× streamIdleTimeoutMs)`, so the 420-second stream guard fires before the default 21-minute subagent threshold.

### Terminal & Images

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `terminal.showImages` | boolean | `true` | Show images in terminal (if supported) |
| `terminal.imageWidthCells` | number | `60` | Preferred inline image width in terminal cells |
| `terminal.clearOnShrink` | boolean | `false` | Clear empty rows when content shrinks (can cause flicker) |
| `terminal.hyperlinks` | boolean or `"auto"` | `"auto"` | Override OSC 8 hyperlink support (advanced, JSON-only) |
| `terminal.images` | string or boolean | `"auto"` | Override image protocol support with `"kitty"`, `"iterm2"`, `false`, or `"auto"` (advanced, JSON-only) |
| `terminal.trueColor` | boolean or `"auto"` | `"auto"` | Override truecolor support (advanced, JSON-only) |
| `images.autoResize` | boolean | `true` | Fit images to Claude's native resolution (2576px long edge, 4784 visual tokens) before sending; smaller images pass through untouched. Hard provider limits are enforced per request even when off |
| `images.blockImages` | boolean | `false` | Block all images from being sent to LLM |

### Shell

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `shellPath` | string | - | Custom shell path (e.g., for Cygwin on Windows); supports a leading `~` for the home directory |
| `shellCommandPrefix` | string | - | Prefix for every bash command (e.g., `"shopt -s expand_aliases"`) |
| `npmCommand` | string[] | - | Command argv used for npm package lookup/install operations (e.g., `["mise", "exec", "node@20", "--", "npm"]`) |

Windows paths in JSON must use forward slashes or escaped backslashes:

```json
{
  "shellPath": "C:/Program Files/Git/bin/bash.exe"
}
```

```json
{
  "shellPath": "C:\\Program Files\\Git\\bin\\bash.exe"
}
```

```json
{
  "npmCommand": ["mise", "exec", "node@20", "--", "npm"]
}
```

`npmCommand` is used for all npm package-manager operations, including installs, uninstalls, and dependency installs inside git packages. User-scoped npm packages install under `~/.pi/agent/npm/`; project-scoped npm packages install under `.pi/npm/`. Use argv-style entries exactly as the process should be launched. When `npmCommand` is configured, git package dependency installs use plain `install` to avoid npm-specific flags in wrappers or alternate package managers.

### Tools

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `defaultTools` | string[] | - | Built-in tools enabled initially. When omitted, Pi uses its standard defaults |

`defaultTools` selects the built-in tools enabled at startup. Extension and SDK custom tools remain enabled. Available built-ins are `read`, `bash`, `powershell`, `edit`, `write`, `grep`, `find`, and `ls`:

```json
{
  "defaultTools": ["bash", "edit", "write"]
}
```

On Windows, select `powershell` instead of `bash`, or include both:

```json
{
  "defaultTools": ["read", "powershell", "edit", "write"]
}
```

An empty array starts with no built-in tools while preserving extension and SDK custom tools. `--tools` replaces this behavior with a strict allowlist for all tools, `--no-tools` disables all tools, and `--no-builtin-tools` disables the built-in defaults. `--exclude-tools` filters the resulting list. A project `defaultTools` array replaces the global array.

### Sessions

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `sessionDir` | string | - | Directory where session files are stored. Accepts absolute or relative paths, plus `~`. |

```json
{ "sessionDir": ".pi/sessions" }
```

When multiple sources specify a session directory, precedence is `--session-dir`, `PI_CODING_AGENT_SESSION_DIR`, then `sessionDir` in settings.json.

### Model Cycling

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `enabledModels` | string[] | - | Model patterns for Ctrl+P cycling (same format as `--models` CLI flag) |

```json
{
  "enabledModels": ["claude-*", "gpt-4o", "gemini-2*"]
}
```

### Markdown

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `markdown.codeBlockIndent` | string | `"  "` | Indentation for code blocks |
| `markdown.mermaid` | string | `"streaming"` | Mermaid rendering mode: `"off"`, `"final"`, or `"streaming"` |

### Resources

These settings define where to load extensions, skills, prompts, and themes from.

Paths in `~/.pi/agent/settings.json` resolve relative to `~/.pi/agent`. Paths in `.pi/settings.json` resolve relative to `.pi`. Absolute paths and `~` are supported.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `packages` | array | `[]` | npm/git packages to load resources from |
| `extensions` | string[] | `[]` | Local extension file paths or directories |
| `skills` | string[] | `[]` | Local skill file paths or directories |
| `prompts` | string[] | `[]` | Local prompt template paths or directories |
| `themes` | string[] | `[]` | Local theme file paths or directories |
| `enableSkillCommands` | boolean | `true` | Register skills as `/skill:name` commands |

Arrays support glob patterns and exclusions. Use `!pattern` to exclude. Use `+path` to force-include an exact path and `-path` to force-exclude an exact path.

#### packages

String form loads all resources from a package:

```json
{
  "packages": ["pi-skills", "@org/my-extension"]
}
```

Object form filters which resources to load:

```json
{
  "packages": [
    {
      "source": "pi-skills",
      "skills": ["brave-search", "transcribe"],
      "extensions": []
    }
  ]
}
```

See [packages.md](packages.md) for package management details.

## Example

```json
{
  "defaultProvider": "anthropic",
  "defaultModel": "claude-sonnet-4-20250514",
  "defaultThinkingLevel": "medium",
  "serviceTier": "default",
  "modelThinkingLevels": {
    "anthropic/claude-sonnet-4-20250514": "high"
  },
  "theme": "dark",
  "compaction": {
    "enabled": true,
    "reserveTokens": 16384,
    "keepRecentTokens": 20000
  },
  "retry": {
    "enabled": true,
    "maxRetries": 3
  },
  "enabledModels": ["claude-*", "gpt-4o"],
  "warnings": {
    "anthropicExtraUsage": true
  },
  "packages": ["pi-skills"]
}
```

## Project Overrides

Project settings (`.pi/settings.json`) override global settings. Nested objects are merged:

```json
// ~/.pi/agent/settings.json (global)
{
  "theme": "dark",
  "compaction": { "enabled": true, "reserveTokens": 16384 }
}

// .pi/settings.json (project)
{
  "compaction": { "reserveTokens": 8192 }
}

// Result
{
  "theme": "dark",
  "compaction": { "enabled": true, "reserveTokens": 8192 }
}
```
