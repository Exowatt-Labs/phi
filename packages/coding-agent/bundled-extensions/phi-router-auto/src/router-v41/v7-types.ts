/**
 * Router v7 contract (docs/spec/router-v7.md §v7.15): the additive `params.v7` section, its closed sets and the rollback
 * pins. Types and frozen constants only (no imports from parse.ts, so parse.ts can import v7.ts without a cycle).
 * Parser: src/router-v41/v7.ts. Absent section → no v7 behaviour; every earlier params file and digest is unchanged.
 */

import type { EffortLevel } from "../contracts/core.ts";
import type { EffortCollapseParams } from "./effort-collapse.ts";

export const ROUTER_V7_REVISION = "router-v7/v2" as const;

export class RouterV7ContractError extends TypeError {
  constructor(where: string, why: string) {
    super(`${where}: ${why}`);
    this.name = "RouterV7ContractError";
  }
}

export const V7_TIERS = ["cheap", "balanced", "strong"] as const;
export type V7Tier = (typeof V7_TIERS)[number];
/** Sub-agent tier table rungs (§v7.3): the three tiers plus the cheap writer rung and the cross-model strong member. */
export const V7_SUBAGENT_RUNGS = ["cheap", "cheapWriter", "balanced", "strong", "strongCrossModel"] as const;
export type V7SubagentRung = (typeof V7_SUBAGENT_RUNGS)[number];

export const V7_TIER_OF_ACTION_REVISION = "tier-of-action/v1" as const;
export const V7_TIER_OF_ACTION_SCHEMA = "phi-router.tier-of-action.v1" as const;
export const V7_RELATION_REVISION = "turn-relation/v1" as const;
export const V7_QUESTION_REVISION = "tier-choice/v1" as const;
/** cache-state/v2 adds the fresh-session rule (user decision 2026-10-13); v1 stays selectable (no fresh-session rule). */
export const V7_CACHE_STATE_REVISIONS = ["cache-state/v1", "cache-state/v2"] as const;
export type V7CacheStateRevision = (typeof V7_CACHE_STATE_REVISIONS)[number];
export const V7_CACHE_STATE_REVISION = "cache-state/v2" as const;
export const V7_CACHE_TTL_REVISION = "cache-ttl/v1" as const;
export const V7_SWITCH_COST_REVISION = "switch-cost/v1" as const;
export const V7_FACETS_REVISION = "facets/v1" as const;
/** Scope of the Jev tier floor (§v7.3; user decision 2026-10-13): `all` requests, or only those Jev's involves_code says involve code. */
export const V7_FLOOR_SCOPE_REVISION = "floor-scope/v1" as const;
export const V7_FLOOR_SCOPES = ["all", "involves_code"] as const;
export type V7FloorScope = (typeof V7_FLOOR_SCOPES)[number];
export const V7_INHERITED_GUARD_REVISION = "inherited-default-guard/v1" as const;
export const V7_COST_TABLE_REVISION = "subagent-cost/v2" as const;
export const V7_PIN_DETECTOR_REVISION = "user-pin/v1" as const;
/** The Jev user-pin detector (§v7.8.3 amendment 2026-10-13): optional `subagents.pinDetector.jev`; absent = lexical only, no default. */
export const V7_PIN_DETECTOR_JEV_REVISION = "user-pin-jev/v2" as const;
export const V7_LIVEAB_REVISION = "live-ab/v1" as const;

/** Cache families with a declared TTL and minimum cacheable input (§v7.4). */
export const V7_CACHE_FAMILIES = ["openai", "anthropic"] as const;

/** Shared tables named by id in params.v7.switchCost (imported as is; the loader checks these bytes). */
export const V7_SHARED_TABLES = Object.freeze({
  "realized-effort-tokens-swe-v4": Object.freeze({ path: "eval/catalogue/realized-effort-tokens-swe-v4/realized-effort-tokens-swe-v4.json", sha256: "b1c240133e60c9efd4c7c20f1e3a95bba838689070803e44765330f7e7f96d99" }),
  "token-ratio-v1": Object.freeze({ path: "eval/catalogue/token-ratio-v1/token-ratio-v1.json", sha256: "a476d0a364dd107bbcc5df6a5510c4fe1711d93bb7e7fb58658852e957688a55" }),
});
export const V7_REALIZED_TOKENS_IDS = ["realized-effort-tokens-swe-v4"] as const;
export const V7_TOKEN_RATIO_IDS = ["token-ratio-v1"] as const;

export const V7_COMPACTION_TURN_START = ["repick", "shadow"] as const;
export const V7_COMPACTION_MID_TASK = ["shadow", "repick"] as const;
export const V7_GUARD_MODES_INHERITED = ["off", "notice", "apply"] as const;

/** Main-thread facets and the rule that consumes each (§v7.5.1); the closed set is the "consuming rule" check. */
export const V7_MAIN_FACETS = ["risky", "prior_work_question"] as const;
/** Sub-agent facets (§v7.8.2 step 3). */
export const V7_SUBAGENT_FACETS = ["writes_code", "review_or_verify", "edits_beyond_named_paths", "needs_tests"] as const;
export const V7_FACETS_MAX = 5;

export const V7_AUTHORITIES = ["router", "respect_brief"] as const;
export const V7_REVIEW_FLOORS = ["author_plus_one", "author"] as const;
export type V7Authority = (typeof V7_AUTHORITIES)[number];

export const V7_GUARD_MODES = ["block", "log", "off"] as const;
export type V7GuardMode = (typeof V7_GUARD_MODES)[number];
export const V7_GUARDS = ["depth", "waveCap", "turnCap", "deadline", "harvest", "zeroTool", "bumpOnce", "writerOverlap", "resultCheck"] as const;
export type V7Guard = (typeof V7_GUARDS)[number];
/** Guards with no blocking meaning (§v7.8.4: a result cannot be blocked; harvest only records). */
export const V7_GUARDS_NEVER_BLOCK: readonly V7Guard[] = Object.freeze(["harvest", "zeroTool", "resultCheck"]);
/** Guards whose `block` mode needs the cost table to price every pool model line (§v7.15). */
export const V7_COST_GUARDS: readonly V7Guard[] = Object.freeze(["waveCap", "turnCap"]);

export const V7_LIVEAB_UNITS = ["cold_task", "phi_session"] as const;
export const V7_LIVEAB_ARMS = ["router", "control", "random2"] as const;
export const V7_LIVEAB_INTERIMS = ["obrien_fleming_1"] as const;

export const V7_SWITCH_KEYS = [
  "turnRouting", "coldRepick", "compactionRepick", "inheritedDefaultGuard", "subagentRouting",
  "codingGate", "codingGateNoLadderStop", "codingGateHomeCreates", "codingGateJev",
  "servingFallback", "servingRefusalFallback", "allowCrossFamilyFallback",
  "testSignals", "outcomeProxies", "feedbackCommand", "goodBadCommand", "logTaskType", "shadowOnly", "liveAB", "turnReassess", "turnReassessDown",
] as const;

export interface V7FileDigest { readonly revision: string; readonly file: string; readonly digest: string }

export interface V7LiveAbParams {
  readonly revision: typeof V7_LIVEAB_REVISION;
  readonly unit: (typeof V7_LIVEAB_UNITS)[number];
  readonly seed: string;
  /** Relative assignment weights of the three arms (integers ≥ 0, at least router and control > 0). */
  readonly weights: Readonly<Record<(typeof V7_LIVEAB_ARMS)[number], number>>;
  /** The control arm: a fixed action under respect_brief with no guard in block (§v7.14.1). */
  readonly control: { readonly action: string; readonly authority: "respect_brief"; readonly guards: Readonly<Record<V7Guard, "log" | "off">> };
  readonly random2: readonly [string, string];
  /** Fixed before launch from the pre-period CV (§v7.14.1); null = not yet fixed (no live A/B may start). */
  readonly plannedUnits: number | null;
  readonly interim: (typeof V7_LIVEAB_INTERIMS)[number];
}

export interface V7Switches {
  readonly turnRouting: boolean; readonly coldRepick: boolean; readonly compactionRepick: boolean; readonly inheritedDefaultGuard: boolean; readonly subagentRouting: boolean;
  readonly codingGate: boolean; readonly codingGateNoLadderStop: boolean; readonly codingGateHomeCreates: boolean;
  /** The coding gate's log-only Jev CG checks (and re-ask); false = the gate sends Jev nothing (§v7.9, 2026-10-13). */
  readonly codingGateJev: boolean;
  readonly servingFallback: boolean; readonly servingRefusalFallback: boolean; readonly allowCrossFamilyFallback: boolean;
  readonly testSignals: "general"; readonly outcomeProxies: boolean; readonly feedbackCommand: boolean; readonly goodBadCommand: boolean; readonly logTaskType: boolean;
  readonly shadowOnly: boolean;
  readonly liveAB: V7LiveAbParams | null;
  /** §v7.5 (2026-10-13, user decision): per-prompt reassessment of a follow-up (Q-TIER answered): up always, down only on a switch-cost pass. */
  readonly turnReassess: boolean;
  /** Reassessment down moves (context Q-TIER only, switch-cost gated, cooldown); false = logged, never applied. Requires turnReassess. */
  readonly turnReassessDown: boolean;
}

export interface V7SubagentParams {
  readonly authority: V7Authority;
  readonly defaultTier: V7Tier;
  /**
   * The sub-agent Jev tier floor (optional key `subagents.jevTierFloor`, 2026-10-13): absent = params.v7.jevTierFloor, and
   * required when that is `cheap`, so lifting the main-thread floor never lifts the sub-agent floor implicitly.
   */
  readonly jevTierFloor: V7Tier;
  /** Ledger lines that lift the sub-agent floor (`subagents.cheapCitations`; required iff jevTierFloor is cheap); null otherwise. */
  readonly cheapCitations: readonly string[] | null;
  readonly jevConcurrency: number;
  /** The sub-agent Jev wave's deadline (S6; optional key, absent = null → params.v7.deadlineMs). */
  readonly deadlineMs: number | null;
  readonly facets: readonly (typeof V7_SUBAGENT_FACETS)[number][];
  readonly facetFiles: Readonly<Partial<Record<(typeof V7_SUBAGENT_FACETS)[number], string>>>;
  readonly roles: { readonly explore: { readonly cap: V7Tier }; readonly implement: Readonly<Record<string, never>>; readonly review: { readonly tier: "author_plus_one"; readonly crossModel: boolean } };
  /**
   * Reviewer floor (§v7.8.2, §v7.8.5; user decision 2026-10-12): `author` with `explicitCritiquePlusOne` (+1 only for a
   * brief that explicitly critiques another agent's output), set in every router-authority arm and also the value when
   * the optional `subagents.review` key is absent (the respect arms omit it); `author_plus_one` stays selectable.
   */
  readonly review: { readonly floor: (typeof V7_REVIEW_FLOORS)[number]; readonly explicitCritiquePlusOne: boolean };
  readonly effortFloor: "low" | "medium" | "high";
  readonly noRaise: true;
  readonly costTable: { readonly revision: typeof V7_COST_TABLE_REVISION; readonly basis: string; readonly meanUsdPerRun: Readonly<Record<string, number>> };
  readonly caps: { readonly perWaveUsd: number; readonly perTurnUsd: number; readonly perChildWallS: number; readonly maxChildWallS: number };
  readonly guards: Readonly<Record<V7Guard, V7GuardMode>>;
  readonly depthLimit: 1;
  readonly guidance: "on" | "off";
  /**
   * `jev` (optional key, additive switch; absent = null): the Jev user-pin detector's digest-pinned question file. When set,
   * every user message is asked once at its arrival and the lexical detector is only its twin (§v7.8.3 amendment 2026-10-13).
   */
  readonly pinDetector: { readonly revision: typeof V7_PIN_DETECTOR_REVISION; readonly aliases: string; readonly jev: { readonly revision: typeof V7_PIN_DETECTOR_JEV_REVISION; readonly file: string; readonly digest: string } | null };
  readonly hintFiles: readonly string[];
  readonly shadow: import("./subagent-shadow-types.ts").SubagentShadowParams;
}

/** Effort ladders (§v7.5.3, amendment 2026-10-15): optional `params.v7.effort`; absent = off (no digest moves). */
export const V7_EFFORT_REVISION = "effort-ladder/v1" as const;
export const V7_EFFORT_ROUTING = ["off", "log", "apply"] as const;
export type V7EffortRouting = (typeof V7_EFFORT_ROUTING)[number];
/** A rung relative to the ladder's anchor (the tier action): one below, the anchor, one above (clamped to the ladder). */
export const V7_EFFORT_SELECTORS = ["lower", "anchor", "upper"] as const;
export type V7EffortSelector = (typeof V7_EFFORT_SELECTORS)[number];
/** Main-thread decision points that pick a tier (follow-ups keep the action in force; holds are the user's). */
export const V7_EFFORT_MAIN_STAGES = ["new_task", "cold_repick", "compaction_repick", "reassess", "code_floor_up"] as const;
export type V7EffortMainStage = (typeof V7_EFFORT_MAIN_STAGES)[number];
/** Sub-agent rows: the derived role, with `implement_mechanical` = an implement brief whose Jev Q-TIER said cheap (floored). */
export const V7_EFFORT_SUBAGENT_ROLES = ["explore", "implement", "implement_mechanical", "review"] as const;
export type V7EffortSubagentRole = (typeof V7_EFFORT_SUBAGENT_ROLES)[number];

/** One tier's ladder: the tier action's model line, its efforts low → high, and whether the gateway applies effort on it. */
export interface V7EffortLadder { readonly line: string; readonly efforts: readonly EffortLevel[]; readonly effortApplied: boolean }
export interface V7EffortParams {
  readonly revision: typeof V7_EFFORT_REVISION;
  readonly effortRouting: V7EffortRouting;
  readonly ladders: { readonly main: Readonly<Record<V7Tier, V7EffortLadder>>; readonly subagent: Readonly<Record<V7SubagentRung, V7EffortLadder>> };
  readonly main: { readonly leanAboveMin: number; readonly stages: Readonly<Record<V7EffortMainStage, { readonly base: V7EffortSelector; readonly leanAbove: V7EffortSelector }>> };
  readonly subagent: { readonly roles: Readonly<Record<V7EffortSubagentRole, V7EffortSelector>> };
}

/** The floor §v7.3 declares; a lifted main-thread floor logs what it would have done (codeFloor.wouldFloor). */
export const V7_DECLARED_JEV_TIER_FLOOR: V7Tier = "balanced";

export interface V7Params {
  readonly revision: typeof ROUTER_V7_REVISION;
  readonly tiers: {
    readonly main: Readonly<Record<V7Tier, string>> & { readonly alternates: Readonly<Partial<Record<V7Tier, string>>> };
    readonly subagent: Readonly<Record<V7SubagentRung, string>> & { readonly alternates: Readonly<Partial<Record<V7SubagentRung, string>>> };
    readonly tierOfAction: V7FileDigest;
  };
  readonly defaultTier: V7Tier;
  /** The main-thread Jev tier floor (§v7.3); `cheap` = lifted (user decision 2026-10-13 on router:v7), cited in cheapCitations. */
  readonly jevTierFloor: V7Tier;
  /** Which requests the floor applies to; `involves_code` names the digest-pinned facet question file (`all`: file and digest null). */
  readonly jevTierFloorScope: { readonly revision: typeof V7_FLOOR_SCOPE_REVISION; readonly scope: V7FloorScope; readonly file: string | null; readonly digest: string | null };
  /** Ledger lines (docs/EXPERIMENTS.md) that justify a cheap jevTierFloor or default tier (§v7.3); absent otherwise. */
  readonly cheapCitations: readonly string[] | null;
  readonly simpleQuestionAction: string;
  readonly deadlineMs: number;
  readonly relation: { readonly revision: typeof V7_RELATION_REVISION; readonly questionFile: string; readonly questionFileDigest: string; readonly newTaskThreshold: number; readonly correctionThreshold: number; readonly idleNewTaskMs: number };
  readonly question: { readonly revision: typeof V7_QUESTION_REVISION; readonly file: string; readonly digest: string; readonly inputChars: number; readonly rotations: number };
  readonly cacheState: {
    readonly revision: V7CacheStateRevision;
    readonly cacheTtl: { readonly revision: typeof V7_CACHE_TTL_REVISION; readonly familyTtlMs: Readonly<Record<(typeof V7_CACHE_FAMILIES)[number], number>> };
    readonly minCacheableInput: Readonly<Record<(typeof V7_CACHE_FAMILIES)[number], number>>;
  };
  readonly switchCost: {
    readonly revision: typeof V7_SWITCH_COST_REVISION;
    /** digest null = the table is not built yet (S2): the horizon is fallbackMedian (§v7.5). */
    readonly remainingCalls: { readonly file: string; readonly digest: string | null; readonly fallbackMedian: number };
    readonly realizedTokens: (typeof V7_REALIZED_TOKENS_IDS)[number];
    readonly tokenRatio: (typeof V7_TOKEN_RATIO_IDS)[number];
  };
  readonly coldRepick: { readonly enabled: boolean };
  readonly compaction: { readonly turnStart: (typeof V7_COMPACTION_TURN_START)[number]; readonly midTask: (typeof V7_COMPACTION_MID_TASK)[number] };
  readonly facets: {
    readonly revision: typeof V7_FACETS_REVISION; readonly max: number;
    readonly main: readonly (typeof V7_MAIN_FACETS)[number][];
    readonly files: Readonly<Partial<Record<(typeof V7_MAIN_FACETS)[number], string>>>;
    /** Question-file digests of every listed facet, main or sub-agent. */
    readonly digests: Readonly<Record<string, string>>;
  };
  readonly inheritedDefaultGuard: { readonly revision: typeof V7_INHERITED_GUARD_REVISION; readonly mode: (typeof V7_GUARD_MODES_INHERITED)[number] };
  readonly longContext: { readonly safetyMarginTokens: number; readonly oneM: string };
  /** The v6 effort-collapse table, pinned (V7_EFFORT_COLLAPSE); tier actions on a collapsed model use its canonical rung. */
  readonly effortCollapse: EffortCollapseParams;
  readonly subagents: V7SubagentParams | null;
  readonly switches: V7Switches;
  /** In-flight cap of the main-thread turn wave (2026-10-14): 10 lets the warm reassessment wave (10 requests) run as one round trip. */
  readonly jevConcurrency: number;
  /** Log-only fresh-session hint on a non-first new task (§v7.5 amendment 2026-10-13): `off` or `log` with its context threshold. */
  readonly freshSessionHint: { readonly mode: "log" | "off"; readonly minContextTokens: number };
  /** Effort ladders within a tier (§v7.5.3); null = the key is absent (effort routing off). */
  readonly effort: V7EffortParams | null;
  /** User-channel answers (§v7.4.1, optional key); absent/undefined = the key is absent (feature off). */
  readonly userChannel?: V7UserChannelParams | null;
}

export const V7_USER_CHANNEL_REVISION = "user-channel/v1" as const;
/**
 * params.v7.userChannel (§v7.4.1): the exact native tool names whose successful text results are human answers. An invalid
 * section disables only this feature (`error` set, `tools` empty); the rest of params.v7 still loads.
 */
export interface V7UserChannelParams { readonly revision: typeof V7_USER_CHANNEL_REVISION; readonly tools: readonly string[]; readonly error: string | null }

/**
 * Rollback (§v7.2): `PHI_ROUTER_V7=off` in the phir process makes the extension load the pinned router:v6-next params
 * instead of a v7 arm (a shadow v7 arm rolls back to router:v6-next-shadow, so a rollback never turns shadow into live).
 * The digests are pins: a rollback whose file no longer has this digest fails closed (plain Phi). Re-pinned when router:v6-next's
 * stall deadline moved from 90 s to Phi's 420 s transport guard (PR #95 review; was 771c08b3… / 0a2e96a5…).
 */
export const V7_ROLLBACK_ENV = "PHI_ROUTER_V7" as const;
export const V7_ROLLBACK_CONTROL = "rollback_v6next" as const;
export const V7_ROLLBACK_TARGETS = Object.freeze({
  live: Object.freeze({ armId: "v6-next", file: "params-v6-next.json", digest: "sha256:e5e751bc15c2f79dd66d72ad4a89aa574d2e25ec007b8928f0ae3fb63f211cf5" }),
  shadow: Object.freeze({ armId: "v6-next-shadow", file: "params-v6-next-shadow.json", digest: "sha256:004ef72676bf72183634439e65c2bd3561085ef6eb22254b407358dd71d9338f" }),
});

/**
 * The v6 effort-collapse catalogue file, pinned: params.v7.effortCollapse names exactly this file and sha256 (an edited or
 * inline table is refused), and its groups are V7_EFFORT_COLLAPSE_PARAMS (a test checks they equal the file's groups).
 */
export const V7_EFFORT_COLLAPSE = Object.freeze({ revision: "effort-collapse/v1", path: "eval/catalogue/effort-collapse-v1.json", sha256: "56f2a519240e4d0793a9f5873f7c274dff2da628a2447cbd917f69fcede6ef33" });
export const V7_EFFORT_COLLAPSE_PARAMS: EffortCollapseParams = Object.freeze({
  revision: "effort-collapse/v1", evidence: Object.freeze({ path: V7_EFFORT_COLLAPSE.path, sha256: V7_EFFORT_COLLAPSE.sha256 }),
  groups: Object.freeze([
    Object.freeze({ providerId: "exowatt", modelId: "opus", efforts: Object.freeze(["low", "medium", "high"]) as readonly EffortLevel[], canonical: "medium" as EffortLevel }),
    Object.freeze({ providerId: "exowatt", modelId: "fable", efforts: Object.freeze(["low", "medium", "high"]) as readonly EffortLevel[], canonical: "medium" as EffortLevel }),
    Object.freeze({ providerId: "exowatt", modelId: "sonnet", efforts: Object.freeze(["medium", "high"]) as readonly EffortLevel[], canonical: "medium" as EffortLevel }),
  ]),
});
