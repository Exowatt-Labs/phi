# Service tiers (OpenAI Fast mode)

OpenAI sells the same model at different processing speeds. phi and the LiteLLM gateway both
expose that choice, and this page is the contract between them: what the tiers cost, the two
ways to select one, which wins, and how phi accounts for the bill.

Applies to direct OpenAI GPT-5.6 requests and the gateway's `*-fast` aliases. The plain canonical
Exowatt aliases (`sol`, `terra`, `luna`) are a separate AWS Bedrock Mantle route: they use a 1M
context window and Mantle pricing, but are not Fast-mode aliases. Bedrock-backed aliases such as
`sonnet`, `opus`, `fable`, and `kimi` otherwise have no such concept and ignore the setting.

## The tiers

| Tier | What it buys | When to reach for it |
|---|---|---|
| `fast` | Up to **2.5× faster** and more consistent latency, at a per-token premium | Interactive work where you are watching the cursor; latency-sensitive user-facing calls |
| `default` | Standard pricing and performance | Everything else — this is phi's default |
| `flex` | ~50% cheaper, with longer and more variable queueing | Bulk, batch-shaped, or unattended work where nobody is waiting |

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

### 2. `--service-tier` / `/settings` — client-side, whole session

```sh
phi --service-tier fast     # this run only
phi --service-tier flex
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
| `--service-tier X` given | **X** — the flag beats everything for that process |
| Model id ends in `-fast`, no flag | **fast** — the alias is an explicit request, so a `default` setting cannot quietly undo it |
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

## Where the pieces live

| Piece | Location |
|---|---|
| CLI flag, settings, footer, cost accounting | `packages/coding-agent/src/{cli/args.ts,core/settings-manager.ts,core/sdk.ts,modes/interactive/components/footer.ts}` |
| Wire serialization + tier-aware pricing | `packages/ai/src/api/openai-{completions,responses}.ts`, `SimpleStreamOptions.serviceTier` in `packages/ai/src/types.ts` |
| `*-fast` gateway aliases | `litellm/config.yaml` in [proxmox-management](https://github.com/Exowatt-Labs/proxmox-management); runbook: [LLM gateway](https://proxmox-management.docs.exowatt.com/services/infrastructure/llm-gateway/) |
| Managed model catalog written into `~/.pi/agent/models.json` | `src/shared/phi-agent-gateway.ts` in [forca](https://github.com/Exowatt-Labs/forca) (Settings → Agents → phi) |

Upstream reference for the settings key and the flag: `settings.md` and `usage.md` in the CLI
docs (`phi docs`).
