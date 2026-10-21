/**
 * Windowed Switchyard stage-router features over τ² tool vocabularies
 * (declared challenger to arm A's fixed two-clean-turn dwell). The score,
 * ambiguity band, compaction override and capable hold are NOT re-implemented:
 * they come from the existing port `decideStage` in
 * `src/optimization/continuity/stage.ts` (revision switchyard-stage-transparent/v1).
 * This module only computes Switchyard's *windowed* inputs to it; the existing
 * per-turn `SignalRow.stage` (fractions, half-width 0.05) is left untouched.
 *
 * Source (Apache-2.0), NVIDIA-NeMo/Switchyard @ 1aebea44ad0245130148dc516db4d649d558364c,
 * crates/libsy/src/algorithms/ (see docs/research/2026-10-05-switchyard-deep-dive.md §1):
 * - util/stage.rs:35 STALL_MIN_TURN_DEPTH 8; :253-275 `dimensions_from_signal`
 *   (binary spinning/exploring partitioned by investigation, depth-gated;
 *   production_intensity = writes+edits over write+edit+read+plan ops)
 * - util/stage.rs:367-381 overrides (compaction, critical, repeated failure)
 * - util/stage.rs:393-426 `pick_tier` (capable iff p > 0.5 + t/2; t = 0.5 → half-width 0.25)
 * - util/stage.rs:578-625 capable hold (2 invocations after an override/dimensions capable pick)
 * - util/tool_signals.rs:950-970 windowed max severity, explicit is_error floored at HARD 0.7,
 *   repeated failure = same fingerprint twice in the window
 * - benchmark/routing-profiles/deepswe-v11-stage-router-luna-sol.toml:59-66
 *   (efficient_first, confidence_threshold 0.5, recent_turn_window 5, capable_hold_turns 2)
 *
 * Declared τ² deviations (all untested): tool vocabulary is a frozen params
 * table; severity is max(§19 classification weight, floor 0.7 when isError) —
 * no text regexes; the repeated-failure fingerprint is tool name + arguments
 * digest (rows retain no result text) and its override needs no model
 * attribution; stall depth is assistant turns (upstream counts messages);
 * identical-call repeats are reported (`repeatedCall`) but not scored under
 * spinMode `switchyard_unknown_only`; handoff note and clean-test hold release
 * are not ported (no τ² test-pass signal).
 *
 * "Switch-down" definition (recorded in params): a settled turn counts toward
 * `switchDown.afterCleanToolTurns` iff the stage decision is NOT capable
 * (efficient or abstain). A literal "score < 0.5" is unreachable by dimensions
 * (one maxed signal tops out at |tanh(0.5)| = 0.462), so efficient is reached
 * only by fall-open, exactly as in Switchyard's efficient_first picker.
 */

import { isKnown } from "../contracts/core.ts";
import {
  decideStage,
  type StageDecision,
  type StageDimensions,
  type StageHoldState,
} from "../optimization/continuity/stage.ts";
import { RECENT_TOOL_RESULTS_WINDOW, type RecentToolResult, type SignalRow } from "./execution-signals.ts";

export const SWITCHYARD_STAGE_REVISION = "switchyard-stage-windowed/v1" as const;
export const SWITCHYARD_STAGE_SOURCE =
  "NVIDIA-NeMo/Switchyard@1aebea44ad0245130148dc516db4d649d558364c crates/libsy/src/algorithms/util/{stage,tool_signals}.rs; deepswe-v11-stage-router-luna-sol.toml" as const;
export const SWITCHYARD_SWITCH_DOWN_DEFINITION =
  "a settled tool turn counts toward switchDown.afterCleanToolTurns iff the windowed stage decision is not capable (efficient or abstain)" as const;

export type StageToolClass = "mutate" | "observe" | "plan" | "new" | "unknown";
export type StageSpinMode = "switchyard_unknown_only" | "identical_call_repeat";
export type StageOverrideAttribution = "any";

/** Frozen tool vocabulary. Exact names win over prefixes; unmatched = `unknown` (excluded from the production denominator, as upstream). */
export interface StageToolVocabulary {
  readonly mutateExact: readonly string[];
  readonly mutatePrefixes: readonly string[];
  readonly observeExact: readonly string[];
  readonly observePrefixes: readonly string[];
  readonly planExact: readonly string[];
  readonly newExact: readonly string[];
}

export interface SwitchyardStageParams {
  readonly revision: typeof SWITCHYARD_STAGE_REVISION;
  readonly source: string;
  readonly switchDownDefinition: typeof SWITCHYARD_SWITCH_DOWN_DEFINITION;
  /** Upstream `recent_turn_window` (profile value 5); must be <= RECENT_TOOL_RESULTS_WINDOW carried on rows. */
  readonly signalWindowCalls: number;
  /** `decideStage` half-width on (0,1); 0.25 == Switchyard confidence_threshold 0.5 (capable iff score > 0.5). */
  readonly ambiguityHalfWidth: number;
  readonly capableHoldInvocations: number;
  /** Explicit isError results are floored at this severity (Switchyard HARD). */
  readonly flaggedErrorSeverityFloor: number;
  readonly spinMode: StageSpinMode;
  /** Assistant-turn depth gate for spinning/exploring (proxy for upstream 8 messages). */
  readonly exploringMinAssistantTurns: number;
  readonly overrideAttribution: StageOverrideAttribution;
  readonly vocabulary: StageToolVocabulary;
  readonly evidence: "untested";
}

/** τ² vocabulary (retail + airline names) per the challenger brief; frozen. */
export const TAU2_STAGE_VOCABULARY: StageToolVocabulary = Object.freeze({
  mutateExact: Object.freeze(["send_certificate", "transfer_to_human_agents"]),
  mutatePrefixes: Object.freeze(["exchange_", "return_", "modify_", "cancel_", "update_", "book_"]),
  observeExact: Object.freeze(["calculate"]),
  observePrefixes: Object.freeze(["get_", "find_", "list_", "search_"]),
  planExact: Object.freeze(["think"]),
  newExact: Object.freeze([] as string[]),
});

export const SWITCHYARD_STAGE_V1: SwitchyardStageParams = Object.freeze({
  revision: SWITCHYARD_STAGE_REVISION,
  source: SWITCHYARD_STAGE_SOURCE,
  switchDownDefinition: SWITCHYARD_SWITCH_DOWN_DEFINITION,
  signalWindowCalls: 5,
  ambiguityHalfWidth: 0.25,
  capableHoldInvocations: 2,
  flaggedErrorSeverityFloor: 0.7,
  spinMode: "switchyard_unknown_only",
  exploringMinAssistantTurns: 4,
  overrideAttribution: "any",
  vocabulary: TAU2_STAGE_VOCABULARY,
  evidence: "untested",
});

export interface WindowedStageFeatures {
  readonly windowSize: number;
  readonly mutateCount: number;
  readonly observeCount: number;
  readonly planCount: number;
  readonly newCount: number;
  readonly unknownCount: number;
  readonly errorCount: number;
  /** Two identical (tool, arguments) calls in the window; reported, scored only under `identical_call_repeat`. */
  readonly repeatedCall: boolean;
  /** Two identical failing (tool, arguments) calls in the window → capable override. */
  readonly repeatedFailure: boolean;
  readonly deepEnough: boolean;
  readonly dimensions: StageDimensions;
}

export interface SwitchyardStageResult {
  readonly features: WindowedStageFeatures;
  readonly decision: StageDecision["decision"];
  readonly source: StageDecision["source"] | "repeated_failure_override";
  readonly signedScore: number;
  readonly reason: string;
  readonly nextHoldRemaining: number;
}

export function classifyStageTool(name: string, vocabulary: StageToolVocabulary): StageToolClass {
  const n = name.toLowerCase();
  if (vocabulary.mutateExact.includes(n)) return "mutate";
  if (vocabulary.observeExact.includes(n)) return "observe";
  if (vocabulary.planExact.includes(n)) return "plan";
  if (vocabulary.newExact.includes(n)) return "new";
  if (vocabulary.mutatePrefixes.some((p) => n.startsWith(p))) return "mutate";
  if (vocabulary.observePrefixes.some((p) => n.startsWith(p))) return "observe";
  return "unknown";
}

function stringList(v: unknown): boolean {
  return Array.isArray(v) && v.every((x) => typeof x === "string" && x.length > 0 && x === x.toLowerCase());
}

function unit(v: unknown): boolean {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
}

export function validateSwitchyardStageParams(p: SwitchyardStageParams): readonly string[] {
  const problems: string[] = [];
  if (p.revision !== SWITCHYARD_STAGE_REVISION) problems.push(`stage.revision must be ${SWITCHYARD_STAGE_REVISION}`);
  if (typeof p.source !== "string" || p.source.length === 0) problems.push("stage.source must be non-empty");
  if (p.switchDownDefinition !== SWITCHYARD_SWITCH_DOWN_DEFINITION) problems.push("stage.switchDownDefinition must be the declared definition");
  if (!(Number.isInteger(p.signalWindowCalls) && p.signalWindowCalls >= 1 && p.signalWindowCalls <= RECENT_TOOL_RESULTS_WINDOW)) {
    problems.push(`stage.signalWindowCalls must be an integer in [1, ${RECENT_TOOL_RESULTS_WINDOW}]`);
  }
  if (!(typeof p.ambiguityHalfWidth === "number" && p.ambiguityHalfWidth >= 0 && p.ambiguityHalfWidth < 0.5)) problems.push("stage.ambiguityHalfWidth must be in [0, 0.5)");
  if (!(Number.isInteger(p.capableHoldInvocations) && p.capableHoldInvocations >= 0)) problems.push("stage.capableHoldInvocations must be an integer >= 0");
  if (!unit(p.flaggedErrorSeverityFloor)) problems.push("stage.flaggedErrorSeverityFloor must be in [0, 1]");
  if (p.spinMode !== "switchyard_unknown_only" && p.spinMode !== "identical_call_repeat") problems.push("stage.spinMode unknown");
  if (!(Number.isInteger(p.exploringMinAssistantTurns) && p.exploringMinAssistantTurns >= 0)) problems.push("stage.exploringMinAssistantTurns must be an integer >= 0");
  if (p.overrideAttribution !== "any") problems.push("stage.overrideAttribution must be 'any'");
  const v = p.vocabulary;
  if (typeof v !== "object" || v === null) {
    problems.push("stage.vocabulary must be an object");
  } else {
    const before = problems.length;
    for (const k of ["mutateExact", "mutatePrefixes", "observeExact", "observePrefixes", "planExact", "newExact"] as const) {
      if (!stringList(v[k])) problems.push(`stage.vocabulary.${k} must be a list of non-empty lower-case strings`);
    }
    if (problems.length === before) {
      const exact = [...v.mutateExact, ...v.observeExact, ...v.planExact, ...v.newExact];
      if (new Set(exact).size !== exact.length) problems.push("stage.vocabulary exact names must be unique across classes");
    }
  }
  if (p.evidence !== "untested") problems.push("stage.evidence must be declared 'untested'");
  return problems;
}

function callKey(r: RecentToolResult): string | null {
  return isKnown(r.argumentsDigest) ? `${r.toolName}\u0000${r.argumentsDigest.value}` : null;
}

/** Switchyard's windowed inputs over the last `signalWindowCalls` settled results of the row. */
export function windowedStageFeatures(row: SignalRow, p: SwitchyardStageParams): WindowedStageFeatures {
  const window = row.recentToolResults.slice(-p.signalWindowCalls);
  let severity = 0;
  let repeatedFailure = false;
  let repeatedCall = false;
  let errorCount = 0;
  const failures = new Set<string>();
  const calls = new Set<string>();
  const counts: Record<StageToolClass, number> = { mutate: 0, observe: 0, plan: 0, new: 0, unknown: 0 };
  for (const r of window) {
    const sev = r.isError ? Math.max(r.errorSeverity, p.flaggedErrorSeverityFloor) : r.errorSeverity;
    severity = Math.max(severity, sev);
    if (r.isError) errorCount += 1;
    const key = callKey(r);
    if (key !== null) {
      if (calls.has(key)) repeatedCall = true;
      calls.add(key);
      if (r.isError) {
        if (failures.has(key)) repeatedFailure = true;
        failures.add(key);
      }
    }
    counts[classifyStageTool(r.toolName, p.vocabulary)] += 1;
  }
  const deepEnough = row.assistantTurnDepth >= p.exploringMinAssistantTurns;
  const noProduction = counts.mutate === 0;
  const investigating = counts.observe + counts.plan >= 1;
  const newActivity = counts.new >= 1;
  // Upstream partition (stage.rs:262-265): at most one of spinning/exploring fires.
  const stalled = p.spinMode === "switchyard_unknown_only" ? !investigating : repeatedCall;
  const spinning = deepEnough && noProduction && stalled && !newActivity ? 1 : 0;
  const exploring = deepEnough && noProduction && !stalled && investigating && !newActivity ? 1 : 0;
  const ops = counts.mutate + counts.observe + counts.plan;
  return Object.freeze({
    windowSize: window.length,
    mutateCount: counts.mutate,
    observeCount: counts.observe,
    planCount: counts.plan,
    newCount: counts.new,
    unknownCount: counts.unknown,
    errorCount,
    repeatedCall,
    repeatedFailure,
    deepEnough,
    dimensions: Object.freeze({
      severity: Math.min(1, severity),
      spinning,
      exploring,
      productionIntensity: ops === 0 ? 0 : counts.mutate / ops,
    }),
  });
}

/**
 * Windowed stage decision for one row. Score/band/compaction override/hold are
 * the existing `decideStage`; the repeated-failure override (attribution `any`)
 * is applied first because `decideStage` requires a model-attributed error,
 * which live τ² never declares.
 */
export function decideSwitchyardStage(row: SignalRow, p: SwitchyardStageParams, holdRemaining: number): SwitchyardStageResult {
  const features = windowedStageFeatures(row, p);
  const prior: StageHoldState = { agentId: null, remaining: holdRemaining };
  const stage = decideStage(
    {
      agentId: null,
      dimensions: features.dimensions,
      errors: [],
      repeatedFailures: 0,
      compaction: row.compactionInTurn,
      cleanPassingTest: row.cleanVerifierPassInTurn,
      hasToolSignals: features.windowSize > 0,
    },
    prior,
    { ambiguityHalfWidth: p.ambiguityHalfWidth, capableHoldInvocations: p.capableHoldInvocations },
  );
  if (features.repeatedFailure && stage.source !== "override") {
    return Object.freeze({
      features,
      decision: "capable",
      source: "repeated_failure_override",
      signedScore: stage.heuristic.signedScore,
      reason: "two identical failing (tool, arguments) calls in the window (attribution: any)",
      nextHoldRemaining: p.capableHoldInvocations,
    });
  }
  return Object.freeze({
    features,
    decision: stage.decision,
    source: stage.source,
    signedScore: stage.heuristic.signedScore,
    reason: stage.reason,
    nextHoldRemaining: stage.nextHold.remaining,
  });
}

function obj(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError(`${path} must be an object`);
  return value as Record<string, unknown>;
}

function list(value: unknown, path: string): readonly string[] {
  if (!Array.isArray(value)) throw new TypeError(`${path} must be an array`);
  return Object.freeze(value.map((x) => x as string));
}

/** Structural parse then semantic validation; never defaults a missing field. */
export function parseSwitchyardStageParams(raw: unknown, path = "stage"): SwitchyardStageParams {
  const o = obj(raw, path);
  const v = obj(o.vocabulary, `${path}.vocabulary`);
  const params: SwitchyardStageParams = Object.freeze({
    revision: o.revision as typeof SWITCHYARD_STAGE_REVISION,
    source: o.source as string,
    switchDownDefinition: o.switchDownDefinition as typeof SWITCHYARD_SWITCH_DOWN_DEFINITION,
    signalWindowCalls: o.signalWindowCalls as number,
    ambiguityHalfWidth: o.ambiguityHalfWidth as number,
    capableHoldInvocations: o.capableHoldInvocations as number,
    flaggedErrorSeverityFloor: o.flaggedErrorSeverityFloor as number,
    spinMode: o.spinMode as StageSpinMode,
    exploringMinAssistantTurns: o.exploringMinAssistantTurns as number,
    overrideAttribution: o.overrideAttribution as StageOverrideAttribution,
    vocabulary: Object.freeze({
      mutateExact: list(v.mutateExact, `${path}.vocabulary.mutateExact`),
      mutatePrefixes: list(v.mutatePrefixes, `${path}.vocabulary.mutatePrefixes`),
      observeExact: list(v.observeExact, `${path}.vocabulary.observeExact`),
      observePrefixes: list(v.observePrefixes, `${path}.vocabulary.observePrefixes`),
      planExact: list(v.planExact, `${path}.vocabulary.planExact`),
      newExact: list(v.newExact, `${path}.vocabulary.newExact`),
    }),
    evidence: o.evidence as "untested",
  });
  const problems = validateSwitchyardStageParams(params);
  if (problems.length > 0) throw new TypeError(`invalid switchyard stage params: ${problems.join("; ")}`);
  return params;
}
