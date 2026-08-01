---
title: phi as the Exowatt agent harness — beyond the fork
status: draft
author: Tim Child
created: 2026-08-01
updated: 2026-08-01
---

# phi as the Exowatt agent harness — beyond the fork

The SW team is standardizing its agent tooling on a stack it controls: **phi** (this fork of
[pi](https://github.com/earendil-works/pi)) as the model-agnostic agent harness, **forca** as the
common orchestrator interface, **feads** as the cross-agent coordination plane, and the
self-hosted **LiteLLM gateway** as the model-routing plane. This proposal covers what "beyond the
simple fork" means: how phi routes models, how we share configuration without forcing uniformity,
how phi agents coordinate through feads, what we harden, how we track upstream, and the gateway
work (Bedrock Mantle, SageMaker) that unlocks cross-family model flows.

## Motivation

- **Model-family flexibility without vendor dependence.** Tim and Felipe live in Claude Code;
  Collin in Cursor/Codex. Claude Code locks flows to one model family; Cursor fixes the
  family problem but makes us dependent on Cursor-the-company for the core of our development
  loop. pi is an actively-developed, extensible, TypeScript, MIT-licensed harness that speaks
  every major provider protocol (`anthropic-messages`, `openai-completions`, `openai-responses`,
  `bedrock-converse-stream`, Google, Mistral, …) — we can point it at anything, including our own
  gateway and self-hosted models.
- **Shared learnings, personal setups.** We want to share the good parts of our configurations
  (skills, prompts, extensions, provider wiring) while keeping personal preferences (themes,
  keybindings, default models, editors) individual. pi's config model supports exactly this split
  (see below); Claude Code's plugin marketplaces gave us a taste, and pi packages are the
  equivalent seam.
- **One stack, three legs, already converging.** feads (beads fork) and forca (orca fork) exist
  and work; forca gained first-class phi setup on 2026-07-31 (gateway config writer, native pi
  chat mode, install flow — forca `84f2ca05a`). phi was the missing leg.

## Current state (verified 2026-08-01)

| Piece | State |
|---|---|
| `Exowatt-Labs/phi` | Private full-history fork of `earendil-works/pi` (created by Felipe 2026-07-31; Tim independently started the same fork hours later — direction confirmed aligned). Delta: upstream CI strip + this docs site. First upstream sync merged 2026-08-01 (32 commits, clean, build/typecheck/smoke green). |
| `Exowatt-Labs/forca` | 27 commits ahead of `stablyai/orca` (rebrand + phi setup layer + e2e). Writes phi's `~/.pi/agent/{models,auth,settings}.json` for gateway use; native pi chat mode. |
| `Exowatt-Labs/feads` | Live at feads.apps.exowatt.com; boards + MCP server + `bd` CLI + workflow docs. forca board covers phi/forca work. |
| LiteLLM gateway | CT 129, `https://llm.dev.exowatt.com`. Per-key virtual keys, model allowlists, spend ledger + Grafana. Serves Bedrock: Claude aliases (`haiku`/`sonnet`/`opus`/…), `deepseek`, `glm`, `minimax`, `gpt-oss`, `llama`, `titan-embed`. Per-dev pilot keys minted 2026-08-01 (`phi-dev-{tim,felipe,collin}`, $5K/mo). No Mantle, no SageMaker yet. |
| This docs site | Live at `phi.docs.exowatt.com`, house-standard exowatt-mkdocs + proposals lifecycle. |
| `dev-tools` workspace | `~/github/workspaces/dev-tools` (→ `Exowatt-Labs/dev-tools`): phi + forca + feads + agents-infrastructure + exowatt-software-marketplace; `task upstream:fetch` reports fork divergence across the trio. |

## Decided (settled — not up for review unless someone objects)

1. **We build on Felipe's fork.** `Exowatt-Labs/phi` as pushed 2026-07-31 is the base; full
   upstream history, independent repo (not a GitHub network fork).
2. **Fork identity: display-only rename.** phi keeps upstream's `pi` binary name, `~/.pi`
   paths, and every storage/protocol literal; "phi" appears on display surfaces only. This
   adopts forca's `FORK.md` discipline (forca already relabels Pi→phi labels-only) — it keeps
   user state portable and upstream merges cheap.
3. **Upstream sync: weekly merge, never rebase, never squash-merge a sync PR** (squashing
   flattens ancestry and breaks the next merge). Procedure in
   [Upstream sync](../fork/upstream-sync.md); sync #1 done 2026-08-01.
4. **Per-dev gateway budget: $5,000/mo** (Tim, 2026-08-01). Keys minted as
   `phi-dev-{tim,felipe,collin}`, 30-day rolling budget, all model aliases, spend attributed
   per person on the existing Grafana dashboard (bead `it-19c`).
5. **feads coordination goes through the `bd` CLI** — no MCP-client work in phi (matches pi's
   design philosophy; see §3).
6. **Distribution is internal-only, always** — no public releases of phi anywhere (same rule as
   forca's FORK.md and org policy). *Which* internal channel is open question 1.

## Proposed design

### 1. Model routing: gateway-first

Every phi install points at the LiteLLM gateway with a **per-developer virtual key** (same
mechanism as per-app keys: model allowlist, monthly budget, spend attribution per person on the
existing Grafana dashboard). Nobody configures raw provider credentials on their laptop.

pi gives us two complementary seams, both already proven:

- **Config-file seam (shipped, in forca):** forca's Settings → Agents → phi panel writes the
  gateway provider into the user's real `~/.pi/agent/models.json` + `auth.json`, so phi behaves
  identically inside forca terminals, forca native chat, and a bare shell.
- **Extension seam (proposed, in the shared package):** an `exowatt-gateway` extension using
  `pi.registerProvider()` with an **async factory that fetches the gateway's model list** at
  startup — new gateway aliases appear in everyone's phi without touching local config. The
  extension sets per-model `api` types: `anthropic-messages` for Claude aliases (LiteLLM's
  `/v1/messages` passthrough preserves native thinking/caching behavior), `openai-completions`
  for the open families, `openai-responses` once Mantle GPT routes exist.

The extension supersedes the static `models.json` entries once stable; forca's writer then only
needs to manage `auth.json` (the key) and defaults.

### 2. Shared vs personal configuration

pi's layering maps cleanly onto "share the good parts, personalize the rest":

| Layer | Mechanism | Ours |
|---|---|---|
| Team-shared | **pi packages** — npm/git bundles of extensions, skills, prompts, themes. `pi install git:github.com/Exowatt-Labs/exowatt-pi-tools` | `exowatt-pi-tools` repo: gateway extension, feads skills, house prompt templates, Exowatt theme. Updated via `pi update`. |
| Per-project | `.pi/` in each repo (extensions/skills/prompts + `.pi/settings.json`), gated by pi's project-trust flow | Repo-specific skills, e.g. site-controller test conventions — same role as `.claude/` project config today. |
| Personal | `~/.pi/agent/settings.json` — default model/thinking level, theme, keybindings, editor | Untouched by the team package. Nobody's setup is forced. |

This is deliberately the same shape as our Claude Code marketplaces (shared plugins vs
`~/.claude` personal config), so the mental model transfers.

### 3. feads coordination from phi

pi intentionally has **no MCP** ("build CLI tools with READMEs"). That is not a blocker — it is
an alignment: feads' first-class interface *is* a CLI (`bd`), with `scripts/feads-agent.mjs env`
providing identity/heartbeat env. Plan:

- Port the feads session-protocol skills (session-open, tasks, coordinate, inbox, wrapup) from
  the Claude Code plugin into **pi skills** (same markdown shape) inside `exowatt-pi-tools`,
  instructing agents to drive `bd` directly.
- The live workflow docs at feads.docs.exowatt.com remain the single source of truth; the pi
  skills stay thin wrappers, exactly like the Claude ones (docs-first pattern).
- If MCP access ever becomes necessary (e.g. for non-feads servers), pi's extension API can add
  an MCP client — but we don't start there.

### 4. forca as the common interface

forca already treats phi as a first-class agent (setup panel, install flow, native chat).
Ongoing rule: phi changes that alter the CLI/RPC surface get checked against forca's runner in
the same iteration (both repos live in the `dev-tools` workspace; `task upstream:fetch` reports
drift across the trio). Collin keeps Cursor/Codex for as long as he wants — forca runs those side
by side, and feads coordination is harness-agnostic, so nobody is forced through phi to
collaborate.

### 5. Hardening the fork

Tracked as bead `forca-hte`; the enumerated phone-home surfaces (from source, not guesswork):

| Surface | Location | Action |
|---|---|---|
| Install/update ping to `pi.dev/api/report-install` | `enableInstallTelemetry` (default **true**) | Default off in the fork. |
| Update check to `pi.dev/api/latest-version` | `utils/version-check.ts`, `PI_SKIP_VERSION_CHECK` | Repoint at our release channel (see open Q1) or disable. |
| Opt-in analytics | `enableAnalytics` (default false, experimental) | Remove or leave off. |
| `/share` → secret GitHub gist | `core/slash-commands.ts` | Disable or redirect to an internal target — session transcripts must not leave our infra. |
| Remote model catalog | `core/remote-catalog-provider.ts` | Review; pin/serve internally if it phones home. |

Everything else about the fork stays **small, additive, enumerable** (see
[Exowatt delta](../fork/exowatt-delta.md)) so weekly upstream merges stay cheap.

### 6. Upstream sync

Weekly merge from `earendil-works/pi` (procedure: [Upstream sync](../fork/upstream-sync.md)).
Upstream landed 32 commits between the fork and sync #1 (merged 2026-08-01, zero conflicts);
letting the gap grow is the main fork risk. Anything generally useful we build goes upstream as
a PR instead of accreting privately — the custom-provider and extension APIs make that mostly
unnecessary anyway.

### 7. Gateway extensions (Bedrock Mantle + SageMaker)

The gateway currently routes plain Bedrock only. Two additions, tracked as beads on the `it`
feads board — `it-k2x`, `it-c92`, `it-19c` — since the gateway config lives in
`proxmox-management`:

1. **Bedrock Mantle — available models now.** LiteLLM supports `bedrock_mantle/<model-id>`
   (AWS's OpenAI-compatible Bedrock surface, launched 2026-06). Add Mantle-served models that
   work through the existing integration (notably Claude Mythos with 1M context) as new aliases
   in `litellm/config.yaml`.
2. **Bedrock Mantle — frontier GPT (luna / terra / sol).** These are **Responses-API-only** on
   Mantle (`/openai/v1/responses`, us-east-2), and LiteLLM has no route to that path yet
   ([BerriAI/litellm#29463](https://github.com/BerriAI/litellm/issues/29463)). Options, in
   preference order: (a) contribute/track the upstream LiteLLM route; (b) LiteLLM pass-through
   endpoint for the Mantle Responses path as an interim (spend attribution still works at the
   key level); (c) direct phi provider (`api: "openai-responses"`, Mantle baseUrl) — last resort,
   bypasses gateway metering. Note the gateway's IAM/agreement checklists apply (Marketplace
   agreement vs IAM-policy failure modes are distinct).
3. **SageMaker.** LiteLLM's `sagemaker_chat/` provider covers self-hosted endpoints; when the
   fine-tuning work lands its first endpoint, register it as a gateway alias with an explicit
   cost map so spend tracking stays honest. Constraints to expect: no native tool-calling on
   some open models, prompt-template quirks — set pi `compat` flags per model.

The naming rule from the 2026-07-24 alias work stands: aliases use **real family names** — the
`luna`/`terra`/`sol` aliases only get created when they route to the actual GPT frontier models.

## Alternatives considered

### Alt 1: Everyone on Cursor

**Pro:** solves model-family flexibility today with zero build effort.
**Con:** deepens dependence on a closed vendor for the core dev loop; no harness extensibility,
no self-hosted routing, no CLI automation parity; the opposite of the feads/forca direction.

### Alt 2: Stay Claude-Code-only

**Pro:** zero migration; excellent harness; our whole skill/plugin estate already targets it.
**Con:** single model family; cross-family flows (GPT planner + Claude implementer, self-hosted
fine-tunes) stay impossible; Collin remains on a separate stack.

### Alt 3: Use upstream pi directly — no fork, ship everything as pi packages

**Pro:** zero fork-maintenance cost; the provider/skill seams genuinely cover most of our needs.
**Con:** no hardening (phone-home, /share gist) without patching; no supply-chain control or
private distribution; no place for surgical fixes when upstream lags. The fork is cheap insurance
as long as the delta stays enumerable — and the real customization ships as packages anyway.

### Alt 4: Another OSS harness (OpenCode, Codex CLI, …)

**Pro:** some have MCP built in or larger communities.
**Con:** pi's extension API, multi-protocol provider layer, and TS monorepo are the best fit for
our stack; forca already integrates pi first-class; switching costs with no compensating win.

## Rollout

1. **Phase 0 — done (2026-07-31/08-01).** Fork (Felipe), dev-tools workspace, docs site,
   this proposal, sync #1, per-dev gateway keys minted.
2. **Phase 1 — plumbing (in progress).** `exowatt-pi-tools` package (gateway extension +
   feads-skills port + prompts) — queued, needs open Q1 only for its update story, not to start;
   hardening PR per §5 table (`forca-hte`) — queued behind open Q2; Dependabot bump PRs for the
   6 inherited example-lockfile alerts (`forca-5fg`) — delegated to Dependabot, merge on arrival.
3. **Phase 2 — SW-team pilot.** Tim + Felipe run phi for a share of real sessions (via forca and
   bare terminal); Collin exercises the forca+phi path alongside Codex. Friction → beads on the
   forca board; weekly notes on the epic.
4. **Phase 3 — model breadth.** Mantle aliases (`it-k2x`); frontier-GPT route per §7 (`it-c92`,
   open Q4); first SageMaker endpoint; cross-family flows (e.g. GPT plan / Claude implement) as
   pi prompts in the shared package.
5. **Phase 4 — company distribution.** forca's install flow + internal release channel (open Q1);
   docs + onboarding; revisit after the pilot proves the stack.

## Open questions — the decisions needed to move forward

Everything below is genuinely undecided; each comes with a recommendation so review is a
yes/no/counter, not a research task.

1. **Distribution channel for phi builds.** `pi update --self` hits pi.dev, so the fork needs its
   own channel. **Recommendation:** forca-managed installs for the three-person pilot (forca
   already ships an install flow); move to internal npm (devpi) + a repointed update check before
   any wider rollout. Decides part of the hardening shape too (update-check target).
2. **Hardening depth.** Default-off telemetry with `PI_OFFLINE` available, or code-level removal
   of the pi.dev endpoints and `/share`? **Recommendation:** default-off + `/share` disabled for
   the pilot (merge-friendly), code-level removal as a gate on Phase 4 — company-wide users won't
   audit their settings.
3. **Upstream-sync ownership.** **Recommendation:** weekly rotation Tim ↔ Felipe to start
   (sync #1 took ~20 min end-to-end including PR); automate a sync-PR bot only if it becomes a
   chore. Needs a name against week 1.
4. **Frontier-GPT path (luna/terra/sol).** Wait for/contribute the upstream LiteLLM
   `/openai/v1/responses` route ([#29463](https://github.com/BerriAI/litellm/issues/29463)), or
   ship a LiteLLM pass-through interim now? **Recommendation:** decide *when* cross-family flows
   need frontier GPT — if this cycle, ship the pass-through (key-level spend attribution still
   works); if next cycle, track upstream and keep the delta zero.

## Notes for the reviewing agent

- Gateway facts sourced from `proxmox-management/docs/services/infrastructure/llm-gateway.md`
  (2026-07-24 alias state) — re-verify aliases against `litellm/config.yaml` before building on
  them; the config is applied via `task litellm:apply`, never edited on CT 129.
- pi provider/extension mechanics sourced from `packages/coding-agent/docs/custom-provider.md`
  and `packages/coding-agent/docs/settings.md` at fork point — re-check after each upstream sync.
- forca's phi integration: forca commits `84f2ca05a` (setup layer) and `1a40a34ef` (native chat);
  fork-identity rules in forca's `docs/forca/FORK.md` (adopted here — Decided §2).
- Related beads: session epics `forca-2sh` / `forca-kwn` (closed — the build trail), hardening
  `forca-hte`, Dependabot follow-up `forca-5fg`, gateway beads `it-k2x` / `it-c92` / `it-19c`.
- Pilot gateway keys live in 1Password (Exowatt General vault, `phi LLM gateway key — <name>`);
  revoke/reissue via the gateway `/key` endpoints on CT 129 — never paste key material into
  docs, beads, or chat.
