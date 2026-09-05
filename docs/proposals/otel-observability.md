---
title: OTel/OTLP observability for phi → Grafana
status: draft
author: Tim Child
created: 2026-08-03
---

# OTel/OTLP observability for phi → Grafana

Give phi the same telemetry we had in Claude Code — traces, metrics, and logs
exported over OTLP to our Grafana stack — and then go past parity by capturing
signal that is specific to *our* stack: which models we route to, how much each
turn costs, and how the phi/feads/forca loop actually gets used. The design keeps
telemetry an **adapter that subscribes to phi's event stream**, so core
packages never depend on OpenTelemetry and the exporter ships as a bundle rather
than a fork delta. Unlike the vendor phone-home the fork hardened *off*, this is
*our* telemetry to *our* Grafana, so it is **on by default** — the team gets the
data without everyone remembering to opt in — with a clean opt-out.

## Motivation

- **We lost telemetry in the move off Claude Code.** The prior setup exported
  metrics/logs/traces over OTLP to `https://otel.share.exowatt.com` (Grafana,
  Cloudflare-Access gated), with content capture on. phi currently exports
  nothing.
- **The stack is worth measuring.** phi is model-agnostic and routes across the
  gateway (Anthropic, GPT via Bedrock Mantle, self-hosted SageMaker). We want to
  see model mix, per-turn token/cost, tool-call patterns, error/retry rates, and
  how sessions flow through feads and forca — data the single-vendor IDEs never
  gave us.
- **Do it without forking core.** phi's own design thesis is that the runtime
  emits a stable event contract and *adapters* turn events into OTel/Sentry/logs.
  Telemetry should be an installable adapter, not instrumentation welded into
  `packages/ai` / `packages/agent`.

## Current state (verified in the fork)

- **No exporter exists.** phi emits no OTLP today.
- **The `PiObservability` design is not implemented.**
  `packages/agent/docs/observability.md` describes a runtime-agnostic
  `traceOperation` / `subscribePiObservability` span-tree API, but none of it is
  in code — no `packages/observability`, no `traceOperation`,
  no `configurePiObservability`.
- **A real event stream already exists and is enough for an MVP.**
  `packages/agent/src/agent-loop.ts` emits a typed `AgentEvent` union through an
  `AgentEventSink`: `agent_start`/`agent_end`, `turn_start`/`turn_end`,
  `message_start`/`message_update`/`message_end`, and
  `tool_execution_start`/`update`/`end`. An adapter can subscribe here **now**,
  without waiting for the fuller design.
- **`@opentelemetry/api@1.9.0` is a dependency of `packages/ai` but imported
  nowhere** — a stale/aspirational entry. We reuse or remove it deliberately
  rather than leaving it dangling.

## Proposed design

A two-phase path, so we get parity fast and richer traces later without a rewrite.

### Phase 1 — MVP adapter on the existing event stream

Ship a standalone package/bundle, `phi-otel` (an extension that registers an
`AgentEvent` listener), that maps the existing events to OTLP and exports to the
same collector Claude Code used:

- **Traces:** `agent_start`→`agent_end` becomes the root span (one per turn);
  `turn_*` and `tool_execution_*` become child spans. Span attributes carry
  model/provider, tool name, token counts, cost, stop reason, error flag, and
  duration.
- **Metrics:** counters and histograms derived from the same events — turns,
  tool calls, tokens (in/out/total), cost, error/retry counts, turn latency,
  time-to-first-token where available.
- **Logs:** structured turn/tool records; content capture opt-in (below).

This reuses the Node OTLP SDK (`@opentelemetry/sdk-node`, `exporter-*-otlp-*`)
inside the adapter only — core packages stay clean.

### Phase 2 — implement `PiObservability` and converge

Build the runtime-agnostic layer the design doc specifies (context propagation
via `AsyncLocalStorage`, `traceOperation` span tree, safe-by-default payloads),
instrument the `packages/ai` provider boundary and session appends, and point the
same adapter at the richer event source. Phase 1's public config (endpoint, gating,
redaction) does not change — only the fidelity of the traces improves (causal
provider-request spans, retries, first-token timing). Upstream-contributable, since
it's the design pi's own maintainers sketched.

### Beyond parity — stack usage signal

On top of the phi-internal events, correlate:

- **Model routing / gateway:** provider + model + gateway virtual-key label per
  turn, so we can see family mix and per-developer/per-model cost.
- **feads:** annotate traces with the active bead/board when a session is
  coordinating, to tie agent time to tracked work.
- **forca:** launch/runner metadata (worktree, runner) as resource attributes.

These are span attributes / resource attributes, not new instrumentation — cheap
once Phase 1 is in.

## Configuration and gating

**On by default; opt-out, not opt-in.** This is deliberately the opposite of the
vendor phone-home the fork disabled (`exowatt-hardening.ts` gates *pi.dev*
telemetry off): internal telemetry to our own collector is something we want
collected across the team by default, so installing the bundle turns it on.

- **Enabled by default; opt out** with `PHI_OTEL=0`. The adapter is also inert
  (no error, no blocking) when no endpoint is configured, so a machine without
  the collector wired up simply exports nothing.
- **Endpoint (parity):** `OTEL_EXPORTER_OTLP_ENDPOINT=https://otel.share.exowatt.com`,
  `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`. Shipped as a sensible default so
  the team lands on the shared collector without per-machine setup.
- **Auth:** the Cloudflare-Access service token goes in
  `OTEL_EXPORTER_OTLP_HEADERS`. Supply it via env; an `op://` reference in
  `phi.env.op`, materialized by `~/.pi/agent/phi-env-gen.sh` into the chmod-600
  `~/.pi/agent/phi.env` that `~/.zprofile` sources, is the tidiest way to keep
  it out of committed config, consistent with how we handle the other launch
  secrets.
- **Standard OTel env vars** (`OTEL_SERVICE_NAME`, resource attributes, sampling)
  are honoured directly, so the adapter is just a normal OTLP client to operators.

## Content capture

Full parity, no behavior change. The prior setup ran with content capture on
(`OTEL_LOG_USER_PROMPTS` / `OTEL_LOG_TOOL_DETAILS` / `OTEL_LOG_TOOL_CONTENT` all
`1`), and we keep it that way: prompts, completions, tool args/results, shell
output, and file contents are **captured by default**. This is internal
telemetry to our own collector — richer data is the point, and the more we
capture the more useful the corpus is to us. Per-stream **opt-out** flags
(`PHI_OTEL_LOG_PROMPTS=0`, `PHI_OTEL_LOG_TOOL_CONTENT=0`, …) exist for anyone who
needs to narrow it, but the default is full capture.

The one hard line is **credentials**: API keys, auth headers, and the CF-Access
token are never placed in any payload, regardless of flags. That is not content
capture, it is a leak — the exporter scrubs them unconditionally.

## Distribution

Ship `phi-otel` as a phi hub bundle (extension kind) published under `tchild/`
first, promoted to `exowatt/` once it has run on more than one machine. Turning
telemetry on for a developer becomes just `hub install exowatt/phi-otel` — it is
active on install (opt-out via `PHI_OTEL=0`), no fork edit, no per-machine build. The collector/Grafana side lives in
`agents-infrastructure` and is out of scope here beyond confirming the endpoint
and dashboards still stand.

## Plan

1. Confirm `otel.share.exowatt.com` is still live and accepts a phi-labelled
   service; move the CF-Access token into 1Password and wire it through
   `phi.env.op`.
2. Build Phase 1 `phi-otel` adapter (traces + metrics + logs from `AgentEvent`),
   validate against the collector, publish under `tchild/`.
3. Add stack-usage attributes (model/gateway, feads bead, forca runner).
4. Build dashboards to parity, then extend with the stack-usage panels.
5. Phase 2: implement `PiObservability`, instrument the provider boundary,
   converge the adapter; consider upstreaming the core layer.
