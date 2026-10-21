/**
 * Router v6 contract (docs/spec/router-v6.md, approved 2026-10-09): the additive `params.v6` section and its closed
 * sets. Types and frozen constants only (no imports from parse.ts, so parse.ts can import this file without a cycle).
 * Behaviour: src/router-v41/v6.ts (pure) and extensions/experimental-continuation-gate.ts (wiring). Absent section →
 * every v6 behaviour off; every earlier params file and digest is unchanged.
 */

import type { Digest } from "../contracts/core.ts";

export const ROUTER_V6_SECTION_SCHEMA = "phi-router.v6.section.v1" as const;

/**
 * v6 switches (each its own feature; absent section = all off):
 * - taskStart: resolveTaskStart at each NEW task (benchmark alias label → recognition → global default) on the
 *   real-use declared table; follow-ups keep the current logical action.
 * - jevTaskType: Jev L1 (3 rotated option orders, build-order presentation) + adaptive narrowed L2 menu on every
 *   recognized request; deterministic task signals only when Jev is off/unavailable/refused.
 * - followUpCue: deterministic new-task vs follow-up cue rule (sticky: no per-message re-typing).
 * - effortFirst: a down move first tries the same model's next lower pool effort (cost guard decides), then the model.
 * - finishReadOff: literal finish read-offs (code touched / a test ran after the last edit / it passed) → one finish
 *   step up + one continuation.
 * - codingGateExtraRules: `git clean -f` with session-created untracked files on disk → hard work_discard; an append
 *   to a home shell rc file → soft shell_rc_append (outside-scope write, not destructive).
 * - userControls: the `/router` command (pin/unpin/off/on/cap/status), user model/effort selection = pin.
 * - longContext: estimated context over the action's window → hard eligibility switch to exowatt-1m (when verified).
 * - deterministicJevFallback: a coding-gate Jev check whose state builder refuses (real session) is not asked; the
 *   rule outcome stands (spec §v6.5.3 item 7); the fact policy falls back to rule-only facts.
 */
export const V6_SWITCHES = [
  "taskStart", "jevTaskType", "followUpCue", "effortFirst", "finishReadOff", "codingGateExtraRules", "userControls", "longContext", "deterministicJevFallback",
] as const;
export type V6Switch = (typeof V6_SWITCHES)[number];

export const V6_CAP_ACTIONS = ["stop_up"] as const;
export type V6CapAction = (typeof V6_CAP_ACTIONS)[number];

export const V6_THRESHOLD_STATUSES = ["fitted_dev", "declared_unfitted", "declared_off"] as const;
export type V6ThresholdStatus = (typeof V6_THRESHOLD_STATUSES)[number];

/** Provenance of one live threshold (spec §v6.5.3 item 6: every threshold carries its dev fire rate). */
export interface V6ThresholdProvenance {
  readonly id: string;
  readonly value: string;
  readonly status: V6ThresholdStatus;
  /** Dev-split fires / opportunities as reported (free text with numbers), or null when unmeasured. */
  readonly devFireRate: string | null;
  readonly ref: string;
}

/**
 * Optional v6 switches (additive after the first v6 digests): absent = off, and an absent key is not re-emitted by v6Json,
 * so every existing params file and digest is unchanged.
 * - evSwitching: the expected-value gate on every up / down / return switch (src/router-v41/ev-switching.ts); requires
 *   the `params.v6.ev` section (human decision 2026-10-09).
 * - subagentRouting: route Phi's built-in `subagent` delegations (§v6.10.5): each brief gets its own tiered start from the
 *   deterministic wide-type pipeline, applied by setting the brief's `model` in the parent's tool_call (no shadow mode,
 *   human decision 2026-10-09); child runs' applied / served identity and cost are logged and the cost counts toward the
 *   session cost cap. Requires `params.v6.wideTypes`.
 * - servedIdentity: decision rows record the gateway's routing headers of the latest provider response of the same request
 *   (Phi `after_provider_response`; served-identity.ts): served model + `v6.served` (model group, gatewayFallback). Log only.
 * - feedbackCommand: `/rate <text>` (alias `/router-feedback`; `/rate` only when no other extension owns it) records the user's words
 *   about the last completed request as a local `human_feedback` row (feedback-command.ts); no model / Jev call.
 * - targetContextCheck: every switch target (ladder / EV fall-through / down / return / serving outage + refusal fallback) is
 *   window-checked in its own token units before it is applied (target-window.ts). Requires `params.v6.ev.tokenRatio`.
 * - codingGateNoLadderStop: the coding commit gate never moves the ladder. A hard rule, a destructive soft call
 *   (coding-gate-rules.ts codingDestructiveSoft) or a gate evaluation error holds the batch with a neutral text and no
 *   stop, freeze or escalation; any other flag (Jev CG2 / CG3, Jev unavailable) is logged and the batch runs; a
 *   non-destructive create under the system temp dir is ordinary (CodingRuleContext.scratchCreate). Requires
 *   `switches.codingGate` (checked at install, where both sections are visible).
 * - v6FinishNudgeOff: the finish read-off is logged (flagged read-offs as a `finish_step` row held by `finish_nudge_off`)
 *   but never steps up or sends a continuation, so the finish-continuation down-move block never opens. Requires
 *   `switches.finishReadOff`.
 * - codingGateHomeCreates: under codingGateNoLadderStop, a create-only operation on a new path under $HOME outside dot /
 *   sensitive dirs is ordinary (CodingRuleContext.homeCreate). Requires `codingGateNoLadderStop`.
 */
export const V6_OPTIONAL_SWITCHES = ["evSwitching", "jevTurnRelation", "jevUserCorrection", "outcomeProxies", "subagentRouting",
  "jevOutputLength", "jevEffortPref", "jevProgLanguage", "jevCurrentInfo", "jevUserAccepts", "safetyFloorLogOnly", "feedbackCommand", "servedIdentity", "targetContextCheck",
  "codingGateNoLadderStop", "v6FinishNudgeOff", "codingGateHomeCreates"] as const;
export type V6OptionalSwitch = (typeof V6_OPTIONAL_SWITCHES)[number];

export const V6_REALIZED_TOKENS_REVISION = "realized-tokens/v2-per-action" as const;
/**
 * params.v6.realizedTokens (additive, router:v6-full 2026-10-11): the pinned SWE realized-token table v2 (repo-relative
 * path + sha256 of its bytes). EV and cost-guard output volumes then use, per action, the SWE value when that action has
 * ≥ minCalls SWE calls, else the pool's τ² value (pool-cost.ts realizedPair `realizedPerAction`). Absent → the v1 rule.
 */
/**
 * router:v6-full 2026-10-11 (pricing runs): SWE realized-token table v3 — v2's per-action rule over more runs, with the rungs
 * of an effort-collapsed group (params.v6.effortCollapse) priced at the group's POOLED mean (eval/catalogue/realized-effort-tokens-swe-v3).
 */
export const V6_REALIZED_TOKENS_REVISION_V3 = "realized-tokens/v3-per-action-pooled" as const;
/** Slice A 2026-10-11: table v4 — v3 + the devbox cheap-start runs, task-mix adjusted on the 10 pricing tasks (eval/catalogue/realized-effort-tokens-swe-v4). */
export const V6_REALIZED_TOKENS_REVISION_V4 = "realized-tokens/v4-per-action-taskmix" as const;
export const V6_REALIZED_TOKENS_REVISIONS = [V6_REALIZED_TOKENS_REVISION, V6_REALIZED_TOKENS_REVISION_V3, V6_REALIZED_TOKENS_REVISION_V4] as const;
/** Optional realizedTokens.scope (slice A review): "coding_only" = the SWE table prices coding task types only (pool-cost.ts realizedScopeFor); absent = every type. */
export const V6_REALIZED_TOKENS_SCOPES = ["coding_only"] as const;
export interface V6RealizedTokensParams { readonly revision: (typeof V6_REALIZED_TOKENS_REVISIONS)[number]; readonly path: string; readonly sha256: string; readonly scope?: (typeof V6_REALIZED_TOKENS_SCOPES)[number] }
/** Table schema each revision must load (the extension rejects any other). */
export const V6_REALIZED_TOKENS_SCHEMA: Readonly<Record<(typeof V6_REALIZED_TOKENS_REVISIONS)[number], string>> = Object.freeze({
  [V6_REALIZED_TOKENS_REVISION]: "phi-router.realized-effort-tokens.swe.v2",
  [V6_REALIZED_TOKENS_REVISION_V3]: "phi-router.realized-effort-tokens.swe.v3",
  [V6_REALIZED_TOKENS_REVISION_V4]: "phi-router.realized-effort-tokens.swe.v4",
});

export interface V6Params {
  readonly schema: typeof ROUTER_V6_SECTION_SCHEMA;
  readonly switches: Readonly<Record<V6Switch, boolean>> & Readonly<Partial<Record<V6OptionalSwitch, boolean>>>;
  /** Real-use start section (task-start.ts RealUseParams JSON; table digest-pinned). */
  readonly realUse: unknown;
  readonly recognition: {
    readonly presentation: "build-order";
    /** Adaptive menu: smallest prefix of L1's ranking with cumulative probability ≥ cut (min/max options). */
    readonly narrowCut: number;
    readonly minOptions: number;
    readonly maxOptions: number;
    /** TASK_MENU_TEMPLATE_DIGEST (v6.ts). */
    readonly menuTemplateDigest: Digest;
    readonly deadlineMs: number;
  };
  readonly followUp: { readonly revision: string; readonly idleGapMs: number };
  readonly finish: { readonly revision: string; readonly maxContinuations: number };
  readonly controls: { readonly costCapUsd: number | null; readonly capAction: V6CapAction };
  readonly longContext: {
    readonly safetyMarginTokens: number;
    readonly oneM: { readonly provider: string; readonly models: readonly string[]; readonly status: "verified" | "unknown"; readonly evidenceRef: string };
  };
  readonly thresholds: readonly V6ThresholdProvenance[];
  /** EV gate params (ev-switching.ts EvParams); null when the optional `ev` section is absent. */
  readonly ev: import("./ev-switching.ts").EvParams | null;
  /**
   * Additive (router:v6-wide-types, 2026-10-09): taxonomy v2 recognition + start (wide-types.ts WideTypesParams JSON;
   * data files digest-pinned, validated against the loaded files at session start). Absent → the v1 real-use path, so
   * router:v6 and every earlier params digest are unchanged.
   */
  readonly wideTypes?: unknown;
  /** Additive (Jev Q1/Q2 turn relation, turn-relation.ts); required by switches jevTurnRelation / jevUserCorrection. */
  readonly turnRelation?: import("./turn-relation.ts").TurnRelationParams;
  /** Additive (Jev catalogue v2 S1–S5, request-facts.ts); required by switches jevOutputLength / jevEffortPref / jevProgLanguage / jevCurrentInfo / jevUserAccepts. */
  readonly requestFacts?: import("./request-facts.ts").RequestFactsParams;
  /** Additive (router:v6-full 2026-10-11): pinned SWE realized-token table v2, per-action rule (V6RealizedTokensParams). */
  readonly realizedTokens?: V6RealizedTokensParams;
  /** Additive (router:v6-full 2026-10-11): effort-collapsed groups (effort-collapse.ts EffortCollapseParams). */
  readonly effortCollapse?: import("./effort-collapse.ts").EffortCollapseParams;
  /**
   * Additive (router:v6-next-general 2026-10-12): "general" = test / verification runs and their outcomes come from the
   * language-agnostic signal (src/layers/jev/test-signals.ts) in the finish read-off, the step test-pass reset, the task
   * state, the rule failure kind and the Jev step context. Absent = the legacy detectors; only "general" is accepted.
   */
  readonly testSignals?: "general";
  /** Additive (router:v6-next-subshadow, 2026-10-12): sub-agent shadow routing, log only (subagent-shadow-types.ts). */
  readonly subagentShadow?: import("./subagent-shadow-types.ts").SubagentShadowParams;
  /** Additive (2026-10-12): per-session live A/B router vs fixed control action (live-ab-types.ts LiveAbParams). */
  readonly liveAB?: import("./live-ab-types.ts").LiveAbParams;
  /** Additive (2026-10-12): notice / apply on an inherited expensive default at session start (live-ab-types.ts). */
  readonly inheritedDefaultGuard?: import("./live-ab-types.ts").InheritedDefaultGuardParams;
}
