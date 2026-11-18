---
title: Phi as the FluxBots agent harness on AWS AgentCore
status: draft
author: Felipe Arce
created: 2026-09-16
related:
  - phi-agent-harness.md
  - https://github.com/Exowatt-Labs/fluxbots
  - https://github.com/Exowatt-EMS/exowatt-agent-core
---

# Phi as the FluxBots agent harness on AWS AgentCore

This proposal makes Phi the model-and-tool-loop harness for FluxBots while retaining AWS Bedrock AgentCore as the managed hosting, IAM, session-lifecycle, Memory, and Gateway layer. It is intentionally limited to FluxBots: other agents in `exowatt-agent-core` remain on the existing Python runtime. The migration preserves FluxBots' invocation, event, approval, effect, and thread contracts so the service and user experience do not depend on which harness is running.

This is a concrete child of [phi as the Exowatt agent harness — beyond the fork](phi-agent-harness.md). It does not supersede that broader proposal.

## Executive summary

FluxBots currently runs a custom Python agent loop inside an AWS AgentCore container. AWS AgentCore is not itself the model/tool harness: it hosts the container and supplies managed services, while `agents/fluxbot/src/fluxbot/runner.py` owns the actual prompt, model, tool, approval, memory, compaction, and event loop.

The proposed change is to deploy a second FluxBot AgentCore runtime implemented in Node.js. That container embeds Phi's `AgentHarness` and `pi-ai` packages, then wraps them with FluxBots-specific adapters. During rollout, the current Python runtime remains available and the FluxBots worker routes only an explicit canary set of bots to the Phi runtime. After contract, safety, reliability, and soak gates pass, all FluxBots traffic moves to Phi and the FluxBot-specific Python loop is retired.

The target ownership split is:

| Layer | Responsibility |
|---|---|
| AWS Bedrock AgentCore | Managed container runtime, invocation transport, runtime-session lifecycle, IAM execution role, Memory, Gateway, and runtime health |
| Phi `AgentHarness` + `pi-ai` | Model/provider abstraction, streaming model loop, tool execution loop, harness lifecycle, session mechanics, compaction, retries, and common observability hooks |
| FluxBots host adapter | `AgentInvocation`, `AgentEvent`, persona and prompt, autonomy policy, approvals, effects and idempotency, tool adapters, AgentCore Memory bridge, and product-specific checkpoints |
| FluxBots worker and service | Run leasing, invocation, canonical event journal, thread projection, budgets, schedules, WebSocket delivery, and user-facing state |

## Motivation

### One harness behavior to improve and operate

Phi already owns Exowatt's general model-provider and tool-loop behavior. FluxBots independently implements many of the same concerns in Python:

- model streaming and tool-call iteration;
- context management and compaction;
- provider error handling;
- token accounting;
- cancellation and settlement;
- tool-result normalization;
- lifecycle observability.

Maintaining two independent loops makes behavior and fixes drift. A provider fix, compaction improvement, or tool-loop hardening in Phi does not automatically benefit FluxBots, while FluxBots has to rediscover the same failure modes.

### FluxBots is a suitable isolated first hosted consumer

FluxBots is already a specialized AgentCore runtime rather than a generic agent template. It has its own versioned invocation contract, canonical event stream, approval state machine, one-runtime-many-personas model, service tools, and Hypergoose integrations. Embedding Phi below those product contracts can therefore be isolated to one runtime without changing other AgentCore users.

### AgentCore remains valuable

This proposal is not a migration away from AWS AgentCore. FluxBots still benefits from:

- runtime-session pinning and lifecycle control;
- an execution role scoped to the selected model and managed services;
- direct Bedrock access from AWS;
- AgentCore Memory;
- AgentCore Gateway;
- managed invocation and streaming transport.

Replacing these with a separately operated container platform is unnecessary for the goal of standardizing the harness.

## Current state

### FluxBots invocation path

The current path is:

1. The FluxBots worker claims a run with a lease and fence.
2. `worker/src/payload.ts` builds `AgentInvocation` version 1.
3. `worker/src/runtime/agentcore.ts` calls `InvokeAgentRuntime` with the bot's derived runtime-session ID.
4. AWS AgentCore sends the payload to the FluxBot container's `POST /invocations` endpoint.
5. `agents/fluxbot/src/main.py` validates the payload and constructs tool and memory adapters.
6. `agents/fluxbot/src/fluxbot/runner.py` runs the model/tool loop and yields canonical `AgentEvent` objects.
7. The AgentCore SDK frames those objects as SSE.
8. `worker/src/runtime/sse.ts` parses the stream and `worker/src/ingest.ts` validates, persists, projects, and publishes every event.

### Existing abstraction seams

The repositories already contain the seams required for this migration:

- `exowatt-agent-core/runtime/src/exowatt_agentcore/app.py` describes its wrapper as thin and keeps the agent framework as a handler implementation choice.
- `exowatt-agent-core/infra/exowatt_agent_core_infra/constructs/agent_runtime.py` builds a `linux/arm64` Docker artifact using AgentCore's HTTP protocol; the container does not have to be Python.
- `fluxbots/worker/src/runtime.ts` defines `AgentRuntimeClient`, separating the worker from a specific runtime implementation.
- `fluxbots/worker/src/runtime/sse.ts` accepts both SSE and NDJSON event framing.
- `phi/packages/agent/src/harness/agent-harness.ts` exposes a host-neutral harness with application-defined tool context and lifecycle hooks.
- `phi/packages/ai` supports Bedrock Converse streaming and ambient AWS credentials, including container task roles.

### Phi readiness caveat

The Phi CLI currently uses `packages/coding-agent/src/core/agent-session.ts`; it has not yet migrated onto the newer generic `AgentHarness`. The `AgentHarness` documentation still identifies incomplete areas including automatic compaction/retry decisions, model-registry design, and an abort-semantics audit.

FluxBots should use `AgentHarness` directly, not embed the interactive coding-agent CLI or experimental `pi-server`. The migration must close and test the subset of readiness gaps required by FluxBots before traffic cutover.

## Goals

1. Make Phi's `AgentHarness` the only model-and-tool-loop harness used by FluxBots.
2. Preserve AWS AgentCore as the FluxBots hosting and managed-services layer.
3. Preserve `AgentInvocation` version 1 and the canonical `AgentEvent` contract during migration.
4. Preserve the existing autonomy, approval, effect, reconciliation, and idempotency semantics exactly.
5. Keep FluxBots thread and run state in the FluxBots service as the authoritative durable state.
6. Roll out per bot with the existing Python runtime available for immediate rollback.
7. Leave every non-FluxBots AgentCore runtime unchanged.
8. Make the exact Phi source version inside each runtime image reproducible and observable.

## Non-goals

- Migrating other AgentCore agents to Phi.
- Replacing AWS AgentCore Runtime, Memory, Gateway, or IAM.
- Moving unrestricted coding-agent tools such as `bash`, `read`, `edit`, `write`, or subagents into FluxBots.
- Making the AgentCore container's local filesystem the durable transcript store.
- Changing the FluxBots UI, public API, event journal, thread projection, or routine semantics.
- Migrating the interactive Phi CLI to `AgentHarness` in the same rollout.
- Creating a universal Node replacement for the shared Python `exowatt-agentcore` package.
- Sending effectful production traffic to both runtimes for shadow comparison.

## Proposed solution

### A second, FluxBots-only Phi runtime

Add a second agent implementation beside the current one:

```text
exowatt-agent-core/
  agents/
    fluxbot/          # current Python runtime, retained during rollout
    fluxbot-phi/      # Node.js AgentCore host embedding Phi
```

`fluxbot-phi/agent.yaml` initially mirrors the current runtime's model, Memory, Gateway, IAM, and lifecycle configuration. The repository's existing agent discovery creates a distinct AgentCore runtime and ARN.

The current Python `runtime/`, `_template`, examples, and unrelated agents remain untouched. Once the Phi runtime has completed the all-dev soak, the FluxBot-specific Python implementation can be removed; the shared Python runtime remains.

### Direct library embedding

The new container imports Phi libraries directly:

- `@earendil-works/pi-agent-core` for `AgentHarness`;
- `@earendil-works/pi-ai` for models and Bedrock Converse streaming.

It does not spawn the `phi` executable and does not embed `@earendil-works/pi-coding-agent` or `pi-server`. This avoids interactive UI, local project discovery, unrestricted filesystem tools, child-process IPC, and unstable server APIs.

### Runtime HTTP host

The Node host implements the AWS AgentCore HTTP contract:

- `GET /ping` for runtime health;
- `POST /invocations` for an invocation;
- reading the AgentCore runtime-session header;
- cancellation when the client disconnects or the worker aborts;
- SSE framing with one canonical FluxBots event per `data:` record;
- graceful shutdown and bounded cleanup.

The FluxBots worker continues to invoke AgentCore through the AWS SDK. It does not consume native Phi events.

### Request and state flow

For each invocation, the Phi host:

1. Validates `AgentInvocation` version 1.
2. Creates invocation-scoped tool context containing the bot, thread, run, service URL, tokens, approval rules, approved effect IDs, disabled tools, connector configuration, and resume state.
3. Reconstructs the model-visible transcript from the thread blocks carried in the invocation.
4. Recalls AgentCore Memory on a best-effort basis and adds it to the system prompt.
5. Creates an in-memory Phi session for the invocation.
6. Constructs the FluxBots persona and system prompt.
7. Runs `AgentHarness.prompt()` or the resume path.
8. Translates Phi lifecycle events into the existing FluxBots `AgentEvent` stream.
9. Writes long-term Memory after a completed turn on a best-effort basis.
10. Emits exactly one terminal FluxBots outcome.

The first production version deliberately reconstructs state from the invocation rather than assuming a warm AgentCore container or durable local disk. A remote Phi `SessionStore` may be evaluated later, but is not required for cutover.

## Contracts and invariants

### Worker-to-runtime contract

`AgentInvocation` version 1 remains the only accepted payload. The Phi host must reject unknown versions before calling a model or tool. Existing fields retain their meanings, including:

- bot and persona;
- prompt, thread, task, trigger, and channel;
- approval rules and approved effect IDs;
- resume decision;
- Memory actor and session IDs;
- tool manifests and disabled tools;
- service, journal, connector, and user tokens;
- last sequence and run identity.

Contract changes discovered during implementation must be made first in `fluxbots/packages/contracts`, versioned deliberately, and supported by both runtimes during the compatibility window. The migration must not silently fork a second payload schema.

### Runtime-to-worker event contract

The Phi host emits the same canonical event types and ordering expected by `worker/src/ingest.ts`, including:

- session and turn start;
- text item start/delta/completion;
- tool call and result items;
- usage updates after model calls;
- effect recorded and reconciled events;
- request opened for approval or input;
- checkpoints after tool rounds and before settlement;
- runtime errors;
- one terminal turn completion.

Native Phi events are an internal implementation detail. The worker continues to validate every streamed object against the FluxBots contract.

### Approval and effect safety

The autonomy layer remains FluxBots code executed around Phi tool calls. Before any effectful action it must:

1. Derive a `ProposedEffect` from the tool and validated arguments.
2. Calculate the same stable idempotency key as the Python runtime.
3. Evaluate bot trust, explicit approval rules, approved effect IDs, and URL/connector policy.
4. Execute, deny, or pause without asking the model to reinterpret the decision.
5. Record an approved or pending effect before execution or pause.
6. Reconcile the effect after execution with a done or failed result.

A resumed approval must execute the exact recorded tool, arguments, effect ID, and idempotency key. It must not ask the model to propose the action again. A denial or answered question becomes model-visible context without performing the denied effect.

No approval bypass, duplicate external effect, or idempotency change is acceptable during rollout.

### Tool exposure

Only tools derived from the invocation's allowed manifests and FluxBots service capabilities are registered. Phi coding tools are not available.

Tool adapters retain their current trust boundaries:

- platform Gateway tools use the runtime's machine identity;
- connector Gateway and Hypergoose tools use the invocation's user/agent identity as currently defined;
- service tools use the short-lived journal token;
- disabled or connector-reserved tools do not fall back to a less-restricted backend;
- tool output is clipped and redacted before becoming model context or an event preview.

### Transcript and Memory ownership

The FluxBots database and event journal remain authoritative for runs, effects, requests, and thread history. AgentCore Memory remains a best-effort long-term recall facility for summaries and user preferences. A Phi session is the model-loop working state for an invocation; it does not replace either durable store.

Failure to recall or write Memory must be observable but must not fail an otherwise valid turn.

## Model integration

The current FluxBot model is the Bedrock cross-region inference profile:

```text
bedrock:us.openai.gpt-5.6-terra
```

The current runtime passes this additional request field:

```json
{
  "reasoning": {
    "effort": "high"
  }
}
```

Phi's Bedrock provider supports ambient AWS credentials and Converse streaming, but its built-in additional reasoning-field mapping currently targets Anthropic models. Before parity testing, the Phi integration must either:

1. add first-class OpenAI-on-Bedrock reasoning support to `pi-ai`; or
2. use the `before_provider_payload` hook to inject the field in the FluxBots host.

First-class `pi-ai` support is preferred if the behavior is provider-generic and testable. A host hook is acceptable for the first FluxBots-only runtime when it avoids coupling unrelated models to an unverified assumption.

The custom model definition must pin the model ID, context size, output limits, pricing metadata, reasoning capability, and strict-tool compatibility used by FluxBots. The AgentCore execution role must retain the same scoped model permissions.

## Phi package distribution

### Problem

Exowatt's `0.83.0-exo.*` Phi packages are not published to public npm; the team distributes the compiled Phi binary through the internal Forca feed. A production container therefore cannot depend on public npm resolving the Exowatt package versions.

### Proposed artifact contract

Extend the Phi release build to emit immutable tarballs for:

- `@earendil-works/pi-ai`;
- `@earendil-works/pi-agent-core`.

Publish them beside the versioned Phi release artifacts with a machine-readable manifest containing:

- Phi version;
- Phi commit SHA;
- artifact names and URLs;
- byte sizes;
- SHA-256 checksums.

The FluxBot Phi runtime pins that manifest in a lock file. The `exowatt-agent-core` deployment workflow downloads and verifies the tarballs before CDK builds the Docker asset. The Dockerfile installs only the verified local artifacts. Feed credentials are build-time inputs and must not appear in the image or package lock.

This is deliberately smaller than introducing a general internal npm registry. If a second service needs Phi libraries, the artifact contract should be revisited and may graduate to a package registry.

### Runtime provenance

Every runtime startup and invocation log includes:

- FluxBot runtime source commit;
- Phi version and commit;
- `pi-ai` and `pi-agent-core` artifact checksums;
- AgentCore runtime version;
- model ID;
- runtime flavor (`python` or `phi`).

The provenance values contain no credentials or prompt content.

## Phi readiness work

Before the Phi runtime can receive all FluxBots traffic, the following `AgentHarness` behavior must be implemented or proven for this host:

1. **Automatic compaction decision:** context budgeting occurs before an overflowing provider request and preserves complete tool-call/result pairs.
2. **Overflow recovery:** a context-length rejection may compact and replay only when no externally visible effect can be duplicated.
3. **Provider retry classification:** transient transport/capacity failures are bounded and observable; semantic failures are not retried blindly.
4. **Abort barrier:** worker lease loss, run timeout, and client cancellation stop model streaming and prevent new tools from starting.
5. **Settlement:** event handlers and pending session writes settle before terminal completion.
6. **Tool termination:** a pending approval can terminate the current model loop cleanly as a waiting outcome.
7. **Usage accounting:** every provider attempt and successful response has attributable usage without double-counting replays.

Changes that are broadly correct belong in Phi's `packages/agent` or `packages/ai`. FluxBots-specific policy and wire behavior remain in the host adapter.

## Rollout plan

### Phase 0 — Freeze compatibility evidence

Before implementation changes behavior:

- record the current `AgentInvocation` and `AgentEvent` schemas;
- export representative fixtures from `fluxbots/packages/contracts`;
- preserve the Python runtime's runner, policy, prompt, connector, Memory, compaction, and URL-policy test corpus;
- capture deterministic model/tool-loop scenarios with fake model and tool backends;
- record baseline CloudWatch metrics for failed runs, waiting runs, invoke latency, tokens, lease expirations, and effect failures.

**Exit gate:** the compatibility suite can run without AWS and identifies event ordering, approval, resume, idempotency, and terminal-outcome regressions.

### Phase 1 — Produce consumable Phi artifacts

In `phi`:

- add reproducible package-tarball outputs to the release pipeline;
- publish the artifact manifest and checksums;
- add a consumer verification script or documented command;
- close the FluxBots-required `AgentHarness` readiness gaps with focused faux-provider tests;
- verify the packages in a clean Node 22 ARM64 container.

**Exit gate:** a clean build can install the pinned artifacts without public npm resolving an Exowatt-only package version, and Phi's focused harness suite passes.

### Phase 2 — Add the parallel Node AgentCore runtime

In `exowatt-agent-core`:

- create `agents/fluxbot-phi` with its own manifest, Node package, lock file, Dockerfile, health route, invocation route, SSE writer, and graceful shutdown;
- add build-time artifact retrieval and checksum verification;
- mirror the current model, Memory, Gateway, IAM, and lifecycle configuration;
- deploy it as a distinct dev runtime without routing worker traffic to it.

**Exit gate:** `/ping` is healthy locally and in AgentCore; a scripted invocation streams valid SSE through the existing FluxBots parser.

### Phase 3 — Reach functional and safety parity

Implement the FluxBots host in vertical slices:

1. invocation validation, persona, thread context, text streaming, usage, and terminal events;
2. read-only platform tools;
3. read-only connector and Hypergoose tools;
4. service tools and bot-to-bot operations;
5. effect proposal, approval pause, denial, answer, and exact resume;
6. AgentCore Memory recall/write;
7. compaction, overflow recovery, cancellation, and provider failures.

Each slice reuses the canonical FluxBots fixtures and adds Node-specific unit tests. Mutating tools remain stubbed until the approval/effect suite passes.

**Exit gate:** the full conformance suite passes with zero malformed events, zero approval bypasses, stable effect/idempotency fixtures, and deterministic terminal outcomes.

### Phase 4 — Add bounded runtime routing

In `fluxbots`:

- retain the current Python `AgentCoreRuntime` client;
- configure a second client for the Phi runtime ARN;
- add a router selected by an explicit set of bot IDs;
- report a composite runtime session epoch so a deployment of either runtime invalidates affected warm-session identifiers safely;
- attach `Runtime=python|phi` to invocation logs and rollout metrics;
- make an empty canary set the default.

The router must not invoke both runtimes for the same effectful run. Recorded replay and shadow comparison use stubbed or read-only tools only.

**Exit gate:** tests prove non-canary bots always use Python, canary bots always use Phi, and removing a bot from the set is an immediate code-free routing rollback after worker deployment/config refresh.

### Phase 5 — Canary in the current dev environment

The checked-in AgentCore and FluxBots deployments currently target dev. Ramp in this order:

1. direct deployed-runtime fixture replay with stubbed tools;
2. dedicated test bots;
3. dedicated approval test bots with controlled effect targets;
4. an explicit allowlist of internal dev bots;
5. all dev bots on Phi;
6. a clean all-dev soak while the Python runtime remains deployed but idle.

The canary exercises at least:

- ordinary chat;
- multiple model/tool rounds;
- platform Gateway read;
- Hypergoose read;
- approved action;
- denied action;
- `always` trust grant;
- question/answer resume;
- connector entitlement failure;
- unavailable Memory;
- provider transport failure;
- context overflow and compaction;
- worker timeout and lease loss.

**Exit gate:** all hard safety gates remain at zero and failure, token, and latency metrics stay within the accepted rollout thresholds for the agreed sample and soak duration.

### Phase 6 — Cut over and remove the old FluxBot loop

After the all-dev soak:

- make the Phi runtime the default;
- retain the Python runtime ARN as the documented rollback target for the agreed retention window;
- stop adding features to the Python FluxBot runtime;
- after the retention window, remove the temporary router, Python FluxBot agent implementation, and obsolete fixtures that are fully represented in the canonical conformance suite;
- keep the shared Python `exowatt-agentcore` runtime and all other agents;
- update durable reference docs to describe Phi as the FluxBots harness and AgentCore as its host.

**Exit gate:** the worker has one production runtime path, the old FluxBot-specific Python loop is absent, other AgentCore agents still build and deploy unchanged, and the deployed docs reflect the final system.

## Validation and acceptance gates

### Contract gates

- Every invocation is validated before model or tool activity.
- Every streamed object validates as canonical `AgentEvent`.
- Event ordering satisfies the worker ingestor's current state machine.
- Every run has exactly one terminal outcome.
- Text and tool streams remain replayable from the event journal.

### Hard safety gates

These must remain at zero throughout canary and soak:

- approval bypasses;
- duplicate externally visible effects;
- changed idempotency keys for equivalent effects;
- execution after a denied approval;
- execution of a connector-reserved tool through a fallback backend;
- malformed events;
- missing terminal events;
- cross-bot transcript, Memory, credential, or tool-context leakage.

Any occurrence stops the rollout and routes canary bots back to Python.

### Reliability gates

- Runtime cancellation prevents new tool calls after lease loss or timeout.
- Partial provider streams do not become malformed persisted assistant/tool state.
- Memory and optional connector failures degrade to bounded, explicit behavior.
- Retried invocations remain safe under the existing worker lease/fence and effect idempotency rules.
- Large threads compact without losing pending approvals or splitting tool-call/result pairs.

### Quality and performance gates

Before canary, record the comparison window, minimum sample, and acceptable deltas. At minimum compare by runtime flavor:

- `RunsDone`, `RunsFailed`, `RunsWaiting`, and `RunsCancelled`;
- `AgentInvokeLatency`, including p50 and p95;
- `TokensUsed` per completed run and per bot;
- `EffectFailures`;
- `LeaseExpirations`;
- provider and tool failure categories;
- model rounds and tool calls per run.

Safety and contract failures use absolute zero thresholds. Performance and quality use agreed relative thresholds against the Python baseline; a regression does not become acceptable solely because the sample is small.

## Observability

The runtime and worker should make a rollout decision possible without inspecting user prompt content.

Required structured dimensions and fields include:

- environment;
- runtime flavor;
- runtime and Phi versions;
- bot ID where already permitted by existing metrics policy;
- run and turn IDs;
- model ID;
- terminal outcome;
- model call count;
- tool call count and tool category, without sensitive arguments;
- compaction count and reason;
- retry count and classified reason;
- approval decision path;
- duration and usage;
- fatal error code.

Existing redaction and privacy-scanning boundaries continue to apply. Raw provider payloads, credentials, connector tokens, approval answers, and unrestricted tool output must not be added to logs or traces.

## Rollback

Rollback is a routing operation, not a data migration:

1. Remove affected bot IDs from the Phi canary set or make the Python client the default.
2. Deploy or refresh the FluxBots worker configuration.
3. Leave the Phi runtime deployed for bounded diagnostics.
4. Continue from the FluxBots service's authoritative thread, request, effect, and event state.

The old Python runtime stays deployed through the all-dev soak and retention window. No cleanup task may delete it before the rollback window closes.

Rollback does not replay a completed effectful run. Existing effect reconciliation and idempotency determine whether a failed/incomplete run may be retried. Ambiguous external-effect state requires reconciliation rather than blind re-execution.

## Security and privacy

- The new container inherits only the existing FluxBot runtime role and model/tool grants.
- Phi package artifacts are immutable and verified by checksum before installation.
- Build credentials never enter Docker layers shipped to AgentCore.
- The host validates all invocation and tool inputs at the trust boundary.
- Service, user, connector, and Gateway identities are not interchangeable.
- Bot-scoped tool context is created per invocation and is never stored in a process-global mutable singleton.
- Tool output and error text are clipped and redacted before model or event exposure.
- Logs and metrics contain provenance and classifications, not credentials or raw prompts.
- No unrestricted Phi coding tools are registered.

A dependency and image scan is required before the first deployed canary and again before all-dev cutover.

## Repository work and ownership

### `phi`

Primary anchors:

- `packages/agent/src/harness/agent-harness.ts` and harness tests;
- `packages/ai/src/api/bedrock-converse-stream.ts` and provider tests;
- `.woodpecker/release.yaml` and `scripts/roadrunner-release.sh`;
- `scripts/upload-to-forca-feed.mjs`;
- package manifests and generated release metadata.

Deliverable: a pinned, tested, consumable Phi harness artifact with the FluxBots-required runtime semantics.

### `exowatt-agent-core`

Primary anchors:

- `agents/fluxbot` as compatibility reference;
- new `agents/fluxbot-phi` runtime;
- `infra/exowatt_agent_core_infra/constructs/agent_runtime.py` only if an additive artifact input is necessary;
- `services/fluxbots/service.yaml` for access to both runtimes during migration;
- AgentCore deployment tests.

Deliverable: a separately deployable Phi-backed FluxBot runtime without changing unrelated agents.

### `fluxbots`

Primary anchors:

- `packages/contracts` invocation and event schemas;
- `worker/src/runtime.ts`;
- `worker/src/runtime/agentcore.ts`;
- `worker/src/payload.ts`;
- `worker/src/ingest.ts`;
- `worker/src/worker.ts`;
- `worker/test` and `testkit/evals`.

Deliverable: a contract suite and bounded per-bot runtime router with observable, reversible rollout.

## Implementation dependency order

The work is intentionally ordered so no effectful traffic reaches an unproven host:

1. Freeze schemas, fixtures, and baseline behavior.
2. Publish and verify Phi library artifacts.
3. Prove Node AgentCore HTTP/SSE compatibility.
4. Prove read-only model and tool behavior.
5. Prove autonomy, effects, approvals, and exact resume.
6. Prove Memory, compaction, retries, cancellation, and usage.
7. Add the worker's per-bot router.
8. Deploy an unrouted Phi runtime.
9. Run replay and dedicated-bot gates.
10. Ramp the explicit canary set.
11. Switch all dev traffic.
12. Soak, document, and remove the old FluxBot-specific loop.

Tasks that change a shared contract are serialized before their consumers. Runtime implementation and worker routing may proceed independently only after the contract fixtures are frozen; the final integration and every effect-safety gate are serialized.

## Alternatives considered

### Replace AWS AgentCore with a separately hosted Phi service

**Advantages:** one fewer AWS-specific runtime contract and complete control over hosting.

**Disadvantages:** discards AgentCore session lifecycle, IAM integration, Memory, Gateway, and existing worker invocation support without helping the primary goal of consolidating the model/tool harness.

**Decision:** reject for this migration.

### Run the interactive `phi` binary or RPC mode inside AgentCore

**Advantages:** superficially closest to the command-line Phi experience.

**Disadvantages:** adds subprocess or IPC boundaries, filesystem and interactive defaults, a larger dependency surface, and an event protocol that still requires translation. `pi-server` is experimental and does not implement the AgentCore HTTP contract.

**Decision:** reject; embed libraries directly.

### Embed `packages/coding-agent` and `AgentSession`

**Advantages:** obtains more of the Phi CLI's currently mature compaction, retry, fallback, and extension behavior immediately.

**Disadvantages:** couples a hosted teammate product to coding-agent-specific resource discovery, settings, extensions, filesystem tools, and session assumptions. It postpones rather than establishes a general harness boundary.

**Decision:** use the generic `AgentHarness`; close the required readiness gaps explicitly.

### Rewrite the existing `fluxbot` runtime in place

**Advantages:** no temporary second runtime or router.

**Disadvantages:** turns deployment into an all-or-nothing cutover and removes immediate rollback precisely while event, approval, and provider parity are being established.

**Decision:** reject; deploy `fluxbot-phi` in parallel.

### Publish all Phi packages to a new internal npm registry first

**Advantages:** conventional package consumption and a reusable distribution mechanism.

**Disadvantages:** introduces registry operations, authentication, retention, and publication policy before there is a second non-Phi consumer.

**Decision:** begin with immutable release tarballs in the existing internal distribution path; revisit after a second consumer appears.

### Shadow every run through both runtimes

**Advantages:** maximum comparison data.

**Disadvantages:** effectful tools could send duplicate messages, mutate external systems twice, or produce conflicting approvals. Even read-only calls double provider cost and may not be deterministic.

**Decision:** shadow only recorded/stubbed or explicitly read-only scenarios; canary live traffic by bot.

## Risks and mitigations

| Risk | Mitigation |
|---|---|
| Phi `AgentHarness` readiness gaps surface under hosted concurrency | Close the enumerated subset first; use faux-provider lifecycle, cancellation, and settlement tests before AgentCore deployment |
| Native Phi events do not match the FluxBots journal contract | Keep a dedicated translation layer and validate every emitted object with the canonical contract |
| Approval or resume semantics drift | Freeze fixtures; port policy deterministically; block mutating tools until exact effect/idempotency tests pass |
| A retry duplicates an external effect | Reuse existing effect IDs and idempotency keys; never retry ambiguous effects blindly; preserve worker lease/fence behavior |
| Runtime-local sessions are lost on recycle | Reconstruct from `AgentInvocation`; keep the FluxBots service authoritative |
| OpenAI-on-Bedrock reasoning settings are silently omitted | Add a request-payload test asserting `reasoning.effort`; verify against the deployed Terra profile |
| Cross-repository package versions drift | Pin Phi version, commit, artifact checksums, and runtime provenance in one lock manifest |
| Node ARM64 image has excessive cold start or memory use | Measure before canary; keep the old runtime available; tune bundle contents without changing contracts |
| Dual runtime routing complicates session epochs | Use a tested composite epoch and keep routing stable for each bot during a run |
| Other AgentCore users are accidentally affected | Add rather than replace `fluxbot-phi`; keep shared Python runtime behavior and unrelated agent synth tests unchanged |

## Decisions requested

Reviewers are asked to approve or modify these proposed defaults:

1. **Hosting:** retain AWS AgentCore and replace only the FluxBot model/tool loop.
2. **Harness:** embed `AgentHarness` and `pi-ai` directly; do not embed the interactive coding-agent.
3. **Isolation:** create a parallel `fluxbot-phi` runtime and canary by explicit bot ID.
4. **Durability:** reconstruct each invocation from FluxBots-owned thread state; keep AgentCore Memory separate.
5. **Distribution:** publish immutable Phi package tarballs and checksums through the existing internal release path.
6. **Source ownership:** keep the first runtime implementation beside the current FluxBot agent in `exowatt-agent-core`; reconsider moving it to the FluxBots repo only after cutover.
7. **Safety:** prohibit effectful dual execution and treat any approval bypass, duplicate effect, or malformed event as an immediate rollback.
8. **Retirement:** delete only the FluxBot-specific Python loop after an agreed clean all-dev soak and rollback-retention window.

## Open questions

1. What minimum canary sample and all-dev soak duration should gate retirement of the Python runtime? Proposed default: all required scenarios plus at least 50 successful representative runs, followed by seven clean days with all dev bots on Phi.
2. Should OpenAI-on-Bedrock reasoning support land as a generic `pi-ai` capability or remain a FluxBots host payload hook initially? Proposed default: implement it generically only if the request shape is verified across the applicable Bedrock model family; otherwise use the narrow host hook.
3. Should the temporary canary selection be an environment allowlist or a durable per-bot configuration field? Proposed default: an environment allowlist because it is operationally reversible and leaves the product schema unchanged; add durable configuration only if canarying becomes a recurring product capability.
4. At what point should the Phi package artifacts graduate from the Forca feed to an internal npm registry? Proposed default: when a second independently deployed service consumes them.

None of these questions blocks building the contract suite, package artifacts, or unrouted dev runtime. The rollout thresholds and retirement window must be resolved before live canary traffic begins.

## Acceptance criteria

The proposal is implemented when all of the following are true:

- FluxBots' default dev runtime embeds a pinned Phi `AgentHarness` and `pi-ai` build.
- AWS AgentCore still hosts the runtime and supplies the same IAM, Memory, Gateway, and lifecycle capabilities.
- The FluxBots worker and service consume the same versioned invocation and event contracts.
- Approval, effect, idempotency, resume, entitlement, and disabled-tool tests pass with no contract exceptions.
- Large-thread, cancellation, lease-loss, provider-failure, and Memory-degradation tests pass.
- Runtime provenance and flavor are observable without logging sensitive payloads.
- The canary and all-dev gates complete without a hard safety failure.
- Rollback to the Python runtime is proven before all-dev cutover.
- The FluxBot-specific Python loop and temporary router are removed only after the retention window.
- Other AgentCore agents continue to build and deploy without behavior changes.
- Phi, FluxBots, and AgentCore reference documentation describes the final ownership boundary.
