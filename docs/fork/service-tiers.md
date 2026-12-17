# Service tiers (fast mode)

OpenAI and Anthropic both sell the same model at a faster processing speed for a per-token
premium. phi exposes that as one **service tier** (`fast` / `default` / `flex`, plus the explicit
Bedrock `ultrafast`) with one toggle,
`/fast`, and this page is the contract: what the tiers cost, the ways to select one, which wins,
and how phi accounts for the bill.

- **OpenAI Fast mode** applies to direct OpenAI GPT-5.6 requests and the gateway's `*-fast`
  aliases. The plain canonical Exowatt aliases (`sol`, `terra`, `luna`) are a separate AWS
  Bedrock Mantle route: they use a 1M context window and Mantle pricing, but are not Fast-mode
  aliases.
- **Anthropic fast mode** applies to first-party `anthropic/claude-opus-5-5`, `claude-opus-5`,
  `claude-opus-4-8`, and `claude-fable-5-2` — see [Anthropic fast mode](#anthropic-fast-mode) below. It is not
  available on Bedrock, so the gateway's `opus` / `fable` / `sonnet` aliases ignore the tier.
- **Bedrock UltraFast** applies to GPT-6 Astra called directly on Amazon Bedrock's OpenAI
  Responses endpoint (Mantle or bedrock-runtime `/openai/v1`): `fast` goes out as
  `service_tier: "ultrafast"` — see [GPT-6 Astra UltraFast on Bedrock](#gpt-6-astra-ultrafast-on-bedrock).
  Other Bedrock models (GPT-6 Sol included) refuse `fast` locally: Bedrock has no `fast` tier.
- Everything else (`kimi`, Google, Copilot, …) has no such concept and ignores the setting.

## `/fast` — toggle it for this session

```
/fast            toggle
/fast on|off     set
/fast status     say what the session will send, and what it costs
```

`/fast` flips the session between the `fast` tier and `default`. It is the phi equivalent of
Claude Code's `/fast`, with one deliberate difference: **it is session-scoped.** The toggle is
recorded in the session file (so `/resume`, `/fork`, and `/clone` keep it) but is never written
to `settings.json`, so it cannot leak into the fresh `phi` processes the `subagent` tool spawns or
into tomorrow's session. If you want fast mode always on, use `--service-tier fast` or
`/settings → Service tier`; `/fast off` still wins over both for the current session. Subagents
get fast mode explicitly: `fast: true` on the `subagent` tool, or `action: "fast"` for a running
child (see [Subagents](subagents.md#fast-mode)).

The footer says what will actually happen:

| Footer | Meaning |
|---|---|
| `claude-opus-5-5 • ↯ fast • high` | fast mode requested and the model supports it |
| `claude-opus-5-5 • ↯ fast (standard) • high` | requested, but the **last response was served at standard speed** (rate limit, capacity, org policy) |
| `claude-sonnet-5 • fast (n/a) • high` | requested, but this model has no fast tier — requests run at standard speed until you switch to one that does |
| `openai.gpt-6-sol • fast (unsupported) • high` | requested on an Amazon Bedrock model with no fast tier — phi refuses the request with an actionable error instead of sending an invalid tier |
| `openai.gpt-6-astra • ↯ ultrafast • high` | explicit `ultrafast` on a model known to serve it; elsewhere it shows plainly as `ultrafast` and the provider decides |
| `luna • default • max` | off |

Turning fast mode on while a turn is streaming takes effect from the next request; the running
request finishes at its current speed. For the best cache economics enable it at the start of a
session: the first fast request after a switch re-writes the whole context at the fast cache-write
rate (2× on Anthropic), once per conversation.

## The tiers

| Tier | What it buys | When to reach for it |
|---|---|---|
| `fast` | Up to **2.5× faster** and more consistent latency, at a per-token premium | Interactive work where you are watching the cursor; latency-sensitive user-facing calls |
| `default` | Standard pricing and performance | Everything else — this is phi's default |
| `flex` | ~50% cheaper, with longer and more variable queueing | Bulk, batch-shaped, or unattended work where nobody is waiting |
| `ultrafast` | Amazon Bedrock UltraFast, sent verbatim as `service_tier: "ultrafast"` (never remapped or downgraded) | GPT-6 Astra on Bedrock (same request as Astra's `/fast`); other models answer with the provider's own error |

!!! info "Fast mode was called Priority processing until 2026-07-30"
    OpenAI renamed it and made it faster for `gpt-5.6-sol` at the same time. `service_tier: "fast"`
    and `service_tier: "priority"` are accepted interchangeably on the wire, and for GPT-5.6 the
    **response** always reports the canonical `priority`, whichever you sent. A response saying
    `priority` is Fast mode working, not a downgrade — see [Reading the tier back](#reading-the-tier-back).

## Pricing

Per 1M tokens, short context, as of 2026-08-03. The [OpenAI pricing page](https://developers.openai.com/api/docs/pricing)
is authoritative — these move.

| Model | Standard in / out | Fast in / out |
|---|---|---|
| `sol` | $5.00 / $30.00 | **$10.00 / $60.00** |
| `terra` | $2.00 / $12.00 | **$4.00 / $24.00** |
| `luna` | $0.20 / $1.20 | **$0.40 / $2.40** |

Fast is a flat 2× on this line; `flex` is 0.5×. Cached-input discounts still apply in Fast mode.

## Two ways to select a tier

### 1. A `*-fast` gateway alias — server-side, per model

The gateway carries three aliases that pin `service_tier: fast` in `litellm/config.yaml`, so the
caller sends nothing special:

| Alias | Upstream |
|---|---|
| `luna-fast` | `openai/gpt-5.6-luna` |
| `terra-fast` | `openai/gpt-5.6-terra` |
| `sol-fast` | `openai/gpt-5.6-sol` |

```sh
phi --model exowatt/luna-fast
```

Use this when a *particular* model should always be fast — a swarm's implementer, say — while the
rest of your session stays standard. It also works from anything that talks to the gateway, not
just phi (curl, the Agent SDK, an app).

The plain `sol` / `terra` / `luna` aliases are deliberately **not** fast. They run through AWS
Bedrock Mantle with a 1M-token context window; Fast mode is only for the separate direct-OpenAI
`*-fast` routes. Fast mode doubles the bill, so it is opt-in by name rather than a silent default.

### 2. `--service-tier` / `/settings` / `/fast` — client-side, whole session

```sh
phi --service-tier fast     # this run only
phi --service-tier flex
phi --service-tier ultrafast --model bedrock-mantle/openai.gpt-6-astra
```

Or persist it: **`/settings` → Service tier** writes `serviceTier` to `~/.pi/agent/settings.json`.

```json
{ "serviceTier": "fast" }
```

phi forwards the resolved tier on OpenAI Chat Completions and Responses requests — except when it
resolves to `default`, which is omitted from the wire entirely (it is a no-op at OpenAI, and
providers without processing tiers reject the parameter). GitHub Copilot is excluded even for
explicit `fast`/`flex`: its API 400s on `service_tier` outright. On non-OpenAI upstreams behind
the gateway the parameter is dropped by LiteLLM's `drop_params`, so a session-wide `fast` does
not break a hop over to `sonnet`.

### Which one wins

| Situation | Tier sent |
|---|---|
| `/fast` used in this session | **what it set** — the latest explicit action in the session wins, over the flag included |
| `--service-tier X` given | **X** — the flag beats the setting and the persisted session toggle for that process |
| Model id ends in `-fast`, no flag, no `/fast` | **fast** — the alias is an explicit request, so a `default` setting cannot quietly undo it |
| Neither | the `serviceTier` setting, else `default` |

The middle row is the load-bearing one: selecting `luna-fast` and getting standard processing
because a config file said `default` would be a silent, expensive lie in the wrong direction.

## Reading the tier back

The footer shows the tier phi will use for the current model, between the model and the thinking
level:

```
luna-fast • fast • max
```

Every response also carries the tier that **actually served it**, which is what phi bills against:

| Response `service_tier` | Meaning | Cost multiplier applied |
|---|---|---|
| `priority` | Fast mode served it (canonical GPT-5.6 spelling) | 2× |
| `flex` | Flex served it | 0.5× |
| `default` | Standard served it — including a **ramp-limit downgrade** of a Fast request | 1× |

That last row is why phi reads the response instead of trusting the request: if OpenAI downgrades
a Fast request under its ramp rate limit, you are charged standard rates, and phi's `/session`
and footer totals should say so too.

## Constraints worth knowing before you turn it on

- **Short context only.** Fast mode does not support OpenAI's long-context requests, fine-tuned
  models, or embeddings. Keep Fast requests under the 272K short-context boundary. For genuinely
  long context, use the plain Mantle alias: the Forca-managed catalog advertises **272K** for the
  direct-OpenAI `*-fast` entries and **1M** for the standard `sol` / `terra` / `luna` entries.
- **Ramp rate limits are shared org-wide.** Sending ≥1M TPM and increasing it >50% within 15
  minutes can silently downgrade requests to `default`. Ramp gradually; don't point a large
  batch job at Fast mode.
- **Scale Tier is separate.** Fast billing does not draw down purchased Scale Tier bundles.
- **Data handling is unchanged.** Fast mode is compatible with data residency, ZDR, and a BAA;
  the data boundary is the same one the GPT-5.6 aliases already have — prompts leave the AWS
  account and are served by OpenAI.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Every `*-fast` call fails `429 … You have no credits remaining`, while `sol`, `terra`, `sonnet`, and `kimi` still answer | The OpenAI account behind the direct-OpenAI fast route is out of credit. Nothing to do with Mantle — plain `sol` / `terra` / `luna` use the AWS route | Add credits on the OpenAI billing page; the gateway needs no restart |
| A tool-enabled turn comes back **empty** — no text, zero tokens, no error | Known phi bug: on the tool-enabled path a failing upstream (e.g. the 429 above) is reported as a successful empty message. `--no-tools` surfaces the real error | Re-run the same prompt with `--no-tools` to see the true failure. Tracked as `forca-msd` |
| Response says `priority` when you asked for `fast` | Expected for GPT-5.6 | Nothing — see the callout above |
| Response says `default` when you asked for `fast` | Ramp rate limit downgraded it, or the alias/flag never reached the provider | Check volume ramp first; then confirm with `task litellm:diff` on CT 129 that the alias still carries `service_tier: fast` |

## Anthropic fast mode

Anthropic offers fast processing for Claude Opus 5.5, Opus 5, Opus 4.8, and Fable 5.2 when
a request carries `speed: "fast"` with the `fast-mode-2026-02-01` beta header. Opus reaches
up to **2.5× output tokens per second** (same weights, same quality; the gain is output speed,
not time-to-first-token). It is a research preview on
the first-party Claude API only — not Bedrock, Vertex, or Foundry — and the organization has to
have it switched on (see [Requirements](#requirements-anthropic)).

With the tier set to `fast`, phi sends `speed: "fast"` on those four models and **only** those
four (with or without a date suffix). Every other model on the `anthropic-messages` API — Sonnet,
Haiku, earlier Fable releases, Opus 4.7 (which rejects the parameter), and Opus 4.6 (which
silently ignores it) — gets a normal request instead of a 400, and the footer shows `fast (n/a)`. A custom `models.json`
entry can override the gate with `compat.supportsFastMode: true|false`, e.g. for a gateway
`anthropic-messages` route that passes `speed` through.

### Pricing

Anthropic prices fast mode as a flat multiple of the standard rates, across the whole 1M context
(no long-context tier), with the prompt-caching multipliers stacking on top:

| Model | Standard in / out | Fast in / out | Fast cache write (5m) / read |
|---|---|---|---|
| `claude-opus-5-5` | $4.00 / $20.00 | **$8.00 / $40.00** | $10.00 / $0.40 |
| `claude-opus-5` | $5.00 / $25.00 | **$10.00 / $50.00** | $12.50 / $1.00 |
| `claude-opus-4-8` | $5.00 / $25.00 | **$10.00 / $50.00** | $12.50 / $1.00 |
| `claude-fable-5-2` | $8.00 / $40.00 | **$16.00 / $80.00** | $20.00 / $0.40 |

phi applies `compat.fastModeCostMultiplier` (default **2**) to all four of the model's `cost`
rates when — and only when — the response says fast mode served it. Fast mode also has its own
rate limit pool, separate from the standard model limits.

### Reading the speed back

With the beta header on, every response reports `usage.speed`: `"fast"` or `"standard"`. phi
records it as `speed` on the assistant message in the session file and bills against **that**,
not against the request — a request that was downgraded is charged standard rates and the footer
switches to `↯ fast (standard)`.

### When the API says no

A fast request can be turned down for reasons that would not apply at standard speed. phi never
lets that fail the turn: it retries the same request **once at standard speed**, attaches an
`anthropic_fast_mode_fallback` diagnostic (with the API's own message) to the assistant message,
prints a one-time notice, and starts a process-wide cooldown during which fast requests go
straight out at standard speed instead of paying a rejected round trip per call:

| API answer | Diagnostic `reason` | Cooldown | Notice |
|---|---|---|---|
| `429` / `529` — fast-mode rate limit, capacity, or usage credits exhausted | `capacity` | `retry-after`, else 60 s (max 5 min); shared by eligible Anthropic models | "Fast mode unavailable (fast-mode rate limit or capacity)…" |
| `400 Fast mode is not enabled for your organization` | `disabled` | 5 min, provider-wide | "Fast mode OFF: …" — phi also turns `/fast` **off** for the session, as Claude Code does, because only an admin can change it |
| `400` rejecting `speed` for this model | `unsupported` | 1 h, that model only | "Fast mode unavailable: …" |

Anything else — auth errors, malformed requests, 5xx — follows the normal retry path at fast speed,
because it would fail at standard speed too.

### Requirements (Anthropic)

- **Organization enablement.** Until an admin enables fast mode, every fast request answers
  `400 Fast mode is not enabled for your organization. An organization admin must enable this
  feature.` (phi handles it as above; you still get your answer at standard speed). Where the
  switch is depends on how you sign in to `anthropic/*`:
    - **Claude subscription (OAuth login — Team / Enterprise):** an Owner enables it at
      [Admin settings → Claude Code](https://claude.ai/admin-settings/claude-code). Fast mode is
      then billed from **usage credits**, which must be turned on, not from the plan's included
      usage.
    - **API key (Console):** an admin enables it in
      [Claude Code preferences](https://platform.claude.com/claude-code/preferences), and the
      organization must have fast mode access provisioned (research preview — account manager or
      [waitlist](https://claude.com/fast-mode)).
- **First-party only.** `exowatt/opus` and the other Bedrock-backed gateway aliases cannot do
  fast mode; the tier is dropped on that hop.

## GPT-6 Astra UltraFast on Bedrock

Amazon Bedrock serves GPT-6 Astra at an **UltraFast** tier: about 4× faster end to end
(3.8 s vs 14.5 s on the same prompt in Collin's test) at **6× every rate** ($66/M input,
$330/M output). There is no console toggle; the request carries `service_tier: "ultrafast"`,
and only the **Responses** API accepts it — Bedrock Converse (phi's built-in
`amazon-bedrock` provider) rejects it, and the `exowatt/astra` gateway alias goes through
LiteLLM chat completions, so neither can do it.

phi treats UltraFast as Astra's `fast` tier, not a separate model. For an `openai-responses`
model whose `baseUrl` is `https://bedrock-mantle.<region>.api.aws/...` or
`https://bedrock-runtime.<region>.amazonaws.com/...` and whose id contains `gpt-6-astra`:

- `/fast`, `--service-tier fast`, or `serviceTier: "fast"` sends `service_tier: "ultrafast"`;
  `--service-tier ultrafast` / `serviceTier: "ultrafast"` sends the same request explicitly.
- A response that reports `ultrafast` reads back as `↯ fast` and is billed at 6×; one that
  reports `default` reads back as `↯ fast (standard)` at standard price.
- Tool JSON-schema keys are sorted before sending. Bedrock renders tool schemas in the order
  sent until the conversation contains a tool call, then canonically, which otherwise moves the
  cached prefix on turn 2 (≈$1.80 per miss at UltraFast prices).

An explicit `ultrafast` is sent verbatim to any OpenAI-style model; phi bills it at 6× only where
the model's fast tier is known to be `ultrafast`, otherwise at standard rates (no invented
multiplier).

**GPT-6.1 Sol on Bedrock serves UltraFast** like Astra: `fast` / `ultrafast` send `service_tier: "ultrafast"` and are billed at 6×.

**GPT-6 Sol (not 6.1) on Bedrock has no fast tier.** Verified 2026-10-09 against `bedrock-mantle`
us-east-1 `/openai/v1/responses` with `openai.gpt-6-sol`: `service_tier: "ultrafast"` and
`"priority"` both answer `400 validation_error … is not supported for 'service_tier' on this
model`; `auto` / `default` succeed and are served at `default`. Bedrock Runtime's
`us.openai.gpt-6-sol` and `global.openai.gpt-6-sol` inference profiles reject `ultrafast` the
same way, so no alternate endpoint serves Sol UltraFast. Bedrock also rejects the
spelling `fast` on every model, so on a Bedrock `/openai/v1` model without a known fast tier,
`/fast on` is refused and a `fast` tier from `--service-tier` or settings fails the request
locally with "Fast mode is not supported for Amazon Bedrock model …" rather than sending an
invalid tier or silently running at standard speed. Use `--service-tier default` for Sol, or
GPT-6 Astra or GPT-6.1 Sol for UltraFast.

Any other Responses endpoint with a renamed fast tier can opt in with
`compat.fastServiceTier` / `compat.fastServiceTierCostMultiplier`; `compat.sortToolSchemaKeys`
forces key sorting on or off.

### Setup (models.json)

```json
"bedrock-mantle": {
  "baseUrl": "https://bedrock-mantle.us-east-1.api.aws/openai/v1",
  "api": "openai-responses",
  "apiKey": "!~/.pi/agent/bin/bedrock-token",
  "models": [{
    "id": "openai.gpt-6-astra",
    "name": "GPT-6 Astra (Bedrock Mantle; /fast = UltraFast)",
    "reasoning": true, "input": ["text", "image"],
    "contextWindow": 1050000, "maxTokens": 128000,
    "cost": { "input": 11, "output": 55, "cacheRead": 1.1, "cacheWrite": 13.75 },
    "thinkingLevelMap": { "off": null, "minimal": null, "low": "low", "medium": "medium",
                          "high": "high", "xhigh": "xhigh", "max": "max" }
  }]
}
```

`bedrock-token` is any command that prints a short-term Bedrock API key minted from your AWS
SSO credentials, e.g. `uv run --with aws-bedrock-token-generator python -c "from
aws_bedrock_token_generator import provide_token; print(provide_token(region='us-east-1'))"`,
cached on disk for 11 h (keys live 12 h). `bedrock-runtime` with model `us.openai.gpt-6-astra`
works the same way.

Use implicit caching (the default): do **not** set `supportsExplicitPromptCacheMode` here —
explicit mode caches only the system prompt, not the conversation.

## Where the pieces live

| Piece | Location |
|---|---|
| `/fast` command, notices, `describeFastMode` | `packages/coding-agent/src/modes/interactive/interactive-mode.ts` |
| Session-scoped tier (`serviceTier`, `setFastMode`, `fastTierKind`, `lastResponseSpeed`, persisted `service_tier` custom entry) | `packages/coding-agent/src/core/agent-session.ts`, seeded from `--service-tier` in `core/sdk.ts` |
| CLI flag, settings, footer, cost accounting | `packages/coding-agent/src/{cli/args.ts,core/settings-manager.ts,core/sdk.ts,modes/interactive/components/footer.ts}` |
| OpenAI wire serialization + tier-aware pricing | `packages/ai/src/api/openai-{completions,responses}.ts`, `SimpleStreamOptions.serviceTier` in `packages/ai/src/types.ts` |
| Bedrock UltraFast: wire tier, 6× pricing, tool-schema key sorting, unsupported-`fast` refusal | `getOpenAIResponsesFastServiceTier()` / `isBedrockOpenAIEndpoint()` / `getUnsupportedFastServiceTierError()` in `packages/ai/src/models.ts`; `toWireServiceTier` / `sortJsonKeys` in `packages/ai/src/api/openai-responses.ts`; advertised in `packages/coding-agent/src/core/service-tier.ts` |
| Anthropic fast mode: `speed` param, beta header, `usage.speed`, fallback + cooldown, 2× pricing | `packages/ai/src/api/anthropic-messages.ts`; model gate `supportsFastMode()` in `packages/ai/src/models.ts`; `compat.supportsFastMode` / `compat.fastModeCostMultiplier` in `packages/ai/src/types.ts` |
| `*-fast` gateway aliases | `litellm/config.yaml` in [proxmox-management](https://github.com/Exowatt-Labs/proxmox-management); runbook: [LLM gateway](https://proxmox-management.docs.exowatt.com/services/infrastructure/llm-gateway/) |
| Managed model catalog written into `~/.pi/agent/models.json` | `src/shared/phi-agent-gateway.ts` in [forca](https://github.com/Exowatt-Labs/forca) (Settings → Agents → phi) |

Upstream reference for the settings key and the flag: `settings.md` and `usage.md` in the CLI
docs (`phi docs`).
