/**
 * Signal-driven stay/switch policy over T18 execution signals (T19).
 *
 * Contract authority: docs/spec/continuity-and-caching.md §17 (the continuity
 * gate cannot select what the cascade did not choose), §19.1 (dwell/hold are
 * experiment parameters; record proposal, current action, hold and reason),
 * §19.2 (hold is a hold on the capable tier; a clean pass releases it).
 *
 * Evidence posture (docs/research/2026-10-05-continuity-signals.md, Conclusion):
 * the only mechanism with observational support is a dwell counter over turn
 * depth, so switch-down is dwell-based. Every escalation trigger (error
 * severity, spin, depth) is a frozen parameter labelled `untested`; nothing
 * here may be described as evidence-based until T21 produces switched cells
 * with negative outcomes and declared error origin.
 *
 * This module is pure. It never applies an action; T20 owns the boundary.
 * The "proposal" in both arms is a frozen policy parameter, declared as such
 * in every decision (`proposalSource`), and must be a member of the legal
 * table supplied in the parameters.
 */

import { EFFORT_LEVELS, type Digest, type ExactAction } from "../contracts/core.ts";
import { digestOf } from "../contracts/digest.ts";
import type { SignalRow } from "./execution-signals.ts";
import {
  decideSwitchyardStage,
  parseSwitchyardStageParams,
  validateSwitchyardStageParams,
  type SwitchyardStageParams,
  type SwitchyardStageResult,
} from "./switchyard-stage.ts";
import {
  ENTITY_READ_TRIGGER_V1,
  SWITCH_DOWN_TRIGGERS,
  entityTriggerFired,
  initialEntityTriggerState,
  isEntityTriggerState,
  observeEntityReads,
  type EntityTriggerState,
  type SwitchDownTrigger,
} from "./entity-read-trigger.ts";

export const SWITCH_POLICY_REVISION = "continuity-switch-policy/v1" as const;

export type SwitchArm = "frontier_start_then_cheap" | "cheap_start_then_escalate";

export type PolicyTier = "frontier" | "cheap";

/** Escalation triggers. Frozen; no retained trace supports any of them (research §Conclusion items 4–6). */
export interface EscalationParams {
  /**
   * Escalate when the settled turn's `errorSeverity` (max §19.2 weight over its
   * classified errors) is at least this value. Compared with `>=`.
   */
  readonly errorSeverityThreshold: number;
  /** Escalate when `spinning` (identical-call repeats / saturation) is at least this value. */
  readonly spinThreshold: number;
  /** Escalate once `toolTurnIndex` reaches this depth while on the cheap tier; `null` disables. */
  readonly atToolTurnDepth: number | null;
  /** Mandatory honesty label: these thresholds have no observational support in the retained corpus. */
  readonly evidence: "untested";
}

export interface SwitchDownParams {
  /**
   * Consecutive clean settled tool turns (no error, no spin) required before proposing the cheap action.
   * Under `rule: "switchyard-stage"` a turn counts iff the windowed stage decision is not capable.
   */
  readonly afterCleanToolTurns: number;
  /**
   * COMBO-V2b (docs/research/2026-10-06-combo-v1-regressions.md): switch-down is
   * eligible only after at least one successful (non-error) settled result of
   * ANY of these tools has been observed in the cell. Absent = no precondition
   * (byte-identical earlier params). The dwell still applies.
   */
  readonly requireObservedTools?: readonly string[];
  /**
   * Domain-neutral precondition (docs/research/2026-10-06-neutral-switch-trigger.md):
   * `adapter-entity-read-v1` derives the required reads from the domain
   * adapters' identity/entity-read classification (`./entity-read-trigger.ts`)
   * instead of a tool-name list. Mutually exclusive with `requireObservedTools`.
   * Absent = no trigger (byte-identical earlier params). The dwell still applies.
   */
  readonly trigger?: SwitchDownTrigger;
}

/**
 * L-RT declared round-trip escalation (docs/research/2026-10-06-gate-extension-points.md §3,
 * mechanism (d)). Absent = no round trip (byte-identical earlier params).
 *
 * Armed only when the policy ADOPTS a cheap -> frontier change it did not make
 * (`action_in_force_mismatch`; the write gate's held-batch escalation reaches
 * the policy this way). A policy-owned escalation never arms it. Once a clean
 * write-tool result has settled on the frontier and `afterWriteCleanTurns`
 * further clean frontier turns pass, the policy proposes the cheap action with
 * reason `round_trip_return`, bypassing its own hold; the decision carries
 * `roundTripReturn: true` so the boundary can bypass its derived dwell and the
 * reversal margin for this proposal only. After `maxRoundTrips` returns the
 * frontier stays (normal hold). Declared, uncalibrated.
 */
export interface RoundTripParams {
  readonly mode: "after_write_gate_escalation";
  /** Further clean frontier turns after the escalated write settles; integer >= 0. */
  readonly afterWriteCleanTurns: number;
  /** Returns allowed per task; integer >= 1. */
  readonly maxRoundTrips: number;
}

/** Declared defaults for a round-trip params file (the parser never fills missing fields). */
export const DEFAULT_ROUND_TRIP: RoundTripParams = Object.freeze({
  mode: "after_write_gate_escalation",
  afterWriteCleanTurns: 1,
  maxRoundTrips: 2,
});

/**
 * Write tools that settle an escalated write batch. Same prefixes and table as
 * `TAU2_WRITE_TOOL_TABLE` in write-gate.ts (`tau2-write-tools-v1`); duplicated
 * here because write-gate.ts -> gate-params.ts -> this module is an import
 * cycle. A test pins equality.
 */
export const ROUND_TRIP_WRITE_TOOL_PREFIXES: readonly string[] = Object.freeze([
  "return_", "exchange_", "modify_", "cancel_", "book_", "update_", "send_certificate",
]);

export type RoundTripPhase = "idle" | "awaiting_write" | "awaiting_clean" | "capped";

export interface RoundTripState {
  readonly phase: RoundTripPhase;
  /** Clean frontier turns since the escalated write settled (awaiting_clean only; 0 otherwise). */
  readonly cleanTurnsAfterWrite: number;
  /** Round-trip returns proposed and applied so far in this task. */
  readonly returns: number;
}

export interface SwitchPolicyParams {
  readonly revision: typeof SWITCH_POLICY_REVISION;
  readonly policyId: string;
  readonly arm: SwitchArm;
  readonly frontierAction: ExactAction;
  readonly cheapAction: ExactAction;
  /** The legal table / nominee output this policy may propose from (§17). */
  readonly legalActions: readonly ExactAction[];
  /** Arm A only; `null` means the policy never switches down (arm B is one-way). */
  readonly switchDown: SwitchDownParams | null;
  readonly escalation: EscalationParams;
  /**
   * Hysteresis: after any policy switch at settled tool turn `t`, switch-down
   * is suppressed through tool turn `t + holdToolTurns` inclusive. Escalation
   * is exempt by design (§17: an action is kept only while its adequacy is
   * supported; §19.1: a capability switch cannot be vetoed by economics).
   */
  readonly holdToolTurns: number;
  /**
   * Absent = the dwell/frozen-trigger rule (arms A/B, byte-identical). Present
   * only on the Switchyard stage challengers: the windowed stage decision
   * replaces `isCleanTurn` for switch-down and adds a capable→escalate trigger.
   */
  readonly rule?: "switchyard-stage";
  /** Required with `rule: "switchyard-stage"`, forbidden otherwise. */
  readonly stage?: SwitchyardStageParams;
  /** L-RT declared round-trip mode; absent = none. */
  readonly roundTrip?: RoundTripParams;
}

export interface SwitchPolicyState {
  readonly revision: typeof SWITCH_POLICY_REVISION;
  /** Action the policy believes is in force (confirmed against `SignalRow.actionInForce` when known). */
  readonly currentAction: ExactAction;
  /** Consecutive clean settled tool turns ending at the last processed row, since the last switch. */
  readonly cleanTurnStreak: number;
  readonly lastSwitchToolTurnIndex: number | null;
  /** Highest `toolTurnIndex` processed; rows must arrive strictly increasing. 0 before any row. */
  readonly lastToolTurnIndex: number;
  readonly switchCount: number;
  /** Switchyard capable-hold invocations remaining; present only under `rule: "switchyard-stage"`. */
  readonly stageHoldRemaining?: number;
  /**
   * Sticky: a `switchDown.requireObservedTools` result has settled cleanly, or
   * the `switchDown.trigger` fired; present only when one of those is declared.
   */
  readonly requiredToolObserved?: boolean;
  /** Present only when `switchDown.trigger` is declared: the trigger's sticky per-domain state. */
  readonly entityTrigger?: EntityTriggerState;
  /** Present only when `roundTrip` is declared. */
  readonly roundTrip?: RoundTripState;
}

export type ContinuityDecisionKind = "keep_current" | "apply_proposal" | "abstain";

export type ContinuityReasonCode =
  | "switch_down_dwell_met"
  | "switch_down_stage_met"
  | "stage_not_efficient"
  | "escalate_stage_override"
  | "escalate_stage_dimensions"
  | "escalate_stage_hold"
  | "escalate_error_severity"
  | "escalate_spin"
  | "escalate_depth"
  | "hold_active"
  | "dwell_not_met"
  | "awaiting_required_tool"
  | "turn_not_clean"
  | "no_trigger"
  | "frontier_terminal"
  | "invalid_params"
  | "proposal_not_legal"
  | "action_in_force_mismatch"
  | "current_action_outside_policy"
  | "out_of_order_row"
  | "round_trip_awaiting_write"
  | "round_trip_write_settled"
  | "round_trip_dwell_not_met"
  | "round_trip_return"
  | "round_trip_state_unknown";

export interface HoldStatus {
  readonly active: boolean;
  readonly sinceToolTurn: number | null;
  /** Last tool turn index (inclusive) during which switch-down stays suppressed. */
  readonly heldThroughToolTurn: number | null;
}

/** The subset of the row the decision actually conditioned on, for the §19.1 record. */
export interface SignalsUsed {
  readonly toolTurnIndex: number;
  readonly clean: boolean;
  readonly cleanTurnStreak: number;
  readonly errorSeverity: number;
  readonly spinning: number;
  readonly actionInForceState: "known" | "unknown" | "not_applicable";
  /** Present only under `switchDown.rule: "switchyard-stage"`. */
  readonly stage?: SwitchyardStageResult;
  /** Present only when `switchDown.requireObservedTools` is declared. */
  readonly requiredToolObserved?: boolean;
  /** Present only when `roundTrip` is declared: round-trip state after observing this row, before any switch. */
  readonly roundTrip?: RoundTripState;
}

interface DecisionBase {
  readonly revision: typeof SWITCH_POLICY_REVISION;
  readonly policyId: string;
  readonly paramsDigest: Digest;
  readonly arm: SwitchArm;
  readonly toolTurnIndex: number;
  readonly currentAction: ExactAction;
  readonly currentTier: PolicyTier | null;
  readonly reasonCode: ContinuityReasonCode;
  readonly reason: string;
  readonly hold: HoldStatus;
  readonly signalsUsed: SignalsUsed;
  /** Both arms propose from frozen parameters, never from a live semantic selection (§17). */
  readonly proposalSource: "frozen_policy_parameter";
  /** State to carry into the next boundary. On `apply_proposal` it assumes the application succeeded. */
  readonly nextState: SwitchPolicyState;
}

export interface KeepCurrentDecision extends DecisionBase {
  readonly kind: "keep_current";
}

export interface ApplyProposalDecision extends DecisionBase {
  readonly kind: "apply_proposal";
  readonly action: ExactAction;
  readonly direction: "switch_down" | "escalate";
  /** Present on escalations: the trigger that fired is a frozen, untested parameter. */
  readonly triggerEvidence: "dwell_counter" | "untested";
  /**
   * Present (true) only on a declared `round_trip_return`: the policy hold was
   * bypassed and the boundary must bypass its derived dwell and reversal margin
   * for this proposal only.
   */
  readonly roundTripReturn?: true;
}

export interface AbstainDecision extends DecisionBase {
  readonly kind: "abstain";
}

export type ContinuityDecision = KeepCurrentDecision | ApplyProposalDecision | AbstainDecision;

export function sameAction(a: ExactAction, b: ExactAction): boolean {
  return a.providerId === b.providerId && a.modelId === b.modelId && a.effort === b.effort;
}

export function switchPolicyParamsDigest(params: SwitchPolicyParams): Digest {
  return digestOf(params);
}

// ---------------------------------------------------------------------------
// Frozen defaults (human decision 2026-10-05: catalogue exowatt/{fable,opus,sonnet}
// × {off,minimal,low,medium,high}; frontier exowatt/fable@high).
// ---------------------------------------------------------------------------

const CATALOGUE_MODELS = ["fable", "opus", "sonnet"] as const;
const CATALOGUE_EFFORTS = ["off", "minimal", "low", "medium", "high"] as const;

/** The 15-action legal table from the human decision; order is fixed so the digest is stable. */
export const CATALOGUE_LEGAL_ACTIONS: readonly ExactAction[] = Object.freeze(
  CATALOGUE_MODELS.flatMap((modelId) =>
    CATALOGUE_EFFORTS.map((effort): ExactAction => Object.freeze({ providerId: "exowatt", modelId, effort })),
  ),
);

export const FRONTIER_ACTION: ExactAction = Object.freeze({ providerId: "exowatt", modelId: "fable", effort: "high" });

/**
 * Frozen cheap action. A policy parameter, not a selection: it is the lowest
 * cost model in the catalogue at the same effort the only positive-ratio
 * predecessor (`sol-two-tool-batches-then-luna-v1`) used for its continuation.
 * `off`/`minimal` were not chosen because no retained trace ran them in a tool
 * loop; T21 may vary this parameter under a declared budget.
 */
export const DEFAULT_CHEAP_ACTION: ExactAction = Object.freeze({ providerId: "exowatt", modelId: "sonnet", effort: "low" });

/**
 * Escalation triggers shared by both default arms. All three are untested:
 * `errorSeverityThreshold` 0.7 equals the model_action_failure weight, so only
 * a producer-declared model-origin error fires it (unknown origin = 0.4 does
 * not; research item 5 says model attribution is currently unobservable, so
 * this trigger cannot fire on any retained trace). `spinThreshold` 1 fires only
 * at saturation (≥2 identical repeats), which has zero observed rows.
 */
const DEFAULT_ESCALATION: EscalationParams = Object.freeze({
  errorSeverityThreshold: 0.7,
  spinThreshold: 1,
  atToolTurnDepth: null,
  evidence: "untested",
});

/**
 * Arm A. `afterCleanToolTurns: 2` and `holdToolTurns: 2` are inherited from
 * the predecessor's "two completed tool batches" and the §19.2 inspected
 * two-invocation hold respectively; neither is tuned.
 */
export const FRONTIER_START_THEN_CHEAP_V1: SwitchPolicyParams = Object.freeze({
  revision: SWITCH_POLICY_REVISION,
  policyId: "fable-high-two-clean-tool-turns-then-sonnet-low-v1",
  arm: "frontier_start_then_cheap",
  frontierAction: FRONTIER_ACTION,
  cheapAction: DEFAULT_CHEAP_ACTION,
  legalActions: CATALOGUE_LEGAL_ACTIONS,
  switchDown: Object.freeze({ afterCleanToolTurns: 2 }),
  escalation: DEFAULT_ESCALATION,
  holdToolTurns: 2,
});

/**
 * Arm B. One-way: no switch-down, frontier is terminal. Depth 6 is a frozen
 * guess at "this task is longer than a cheap model has been observed to
 * finish" — untested, chosen above the median settled-turn count of the
 * retained corpus so it rarely fires on short tasks.
 */
export const CHEAP_START_THEN_ESCALATE_V1: SwitchPolicyParams = Object.freeze({
  revision: SWITCH_POLICY_REVISION,
  policyId: "sonnet-low-then-escalate-fable-high-v1",
  arm: "cheap_start_then_escalate",
  frontierAction: FRONTIER_ACTION,
  cheapAction: DEFAULT_CHEAP_ACTION,
  legalActions: CATALOGUE_LEGAL_ACTIONS,
  switchDown: null,
  escalation: Object.freeze({ ...DEFAULT_ESCALATION, atToolTurnDepth: 6 }),
  holdToolTurns: 2,
});

// ---------------------------------------------------------------------------
// Validation and state
// ---------------------------------------------------------------------------

function isLegal(action: ExactAction, legal: readonly ExactAction[]): boolean {
  return legal.some((candidate) => sameAction(candidate, action));
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

export function validateSwitchPolicyParams(params: SwitchPolicyParams): readonly string[] {
  const problems: string[] = [];
  if (params.revision !== SWITCH_POLICY_REVISION) problems.push(`revision must be ${SWITCH_POLICY_REVISION}`);
  if (typeof params.policyId !== "string" || params.policyId.length === 0) problems.push("policyId must be non-empty");
  if (params.arm !== "frontier_start_then_cheap" && params.arm !== "cheap_start_then_escalate") problems.push("arm unknown");
  if (!Array.isArray(params.legalActions) || params.legalActions.length === 0) problems.push("legalActions must be non-empty");
  if (!isLegal(params.frontierAction, params.legalActions)) problems.push("frontierAction is not in the legal table");
  if (!isLegal(params.cheapAction, params.legalActions)) problems.push("cheapAction is not in the legal table");
  if (sameAction(params.frontierAction, params.cheapAction)) problems.push("frontierAction and cheapAction must differ");
  if (params.arm === "frontier_start_then_cheap" && params.switchDown === null) problems.push("frontier_start arm requires switchDown");
  if (params.switchDown !== null && !(isNonNegativeInt(params.switchDown.afterCleanToolTurns) && params.switchDown.afterCleanToolTurns >= 1)) {
    problems.push("switchDown.afterCleanToolTurns must be an integer >= 1");
  }
  if (params.switchDown !== null && params.switchDown.requireObservedTools !== undefined) {
    const tools = params.switchDown.requireObservedTools;
    if (!Array.isArray(tools) || tools.length === 0 || tools.some((t) => typeof t !== "string" || t.length === 0)
      || new Set(tools).size !== tools.length) {
      problems.push("switchDown.requireObservedTools must be a non-empty array of distinct non-empty tool names when present");
    }
  }
  if (params.switchDown !== null && params.switchDown.trigger !== undefined) {
    if (!SWITCH_DOWN_TRIGGERS.includes(params.switchDown.trigger)) problems.push(`switchDown.trigger must be one of ${SWITCH_DOWN_TRIGGERS.join("|")} when present`);
    if (params.switchDown.requireObservedTools !== undefined) problems.push("switchDown.trigger and switchDown.requireObservedTools are mutually exclusive");
  }
  if (params.rule !== undefined || params.stage !== undefined) {
    if (params.rule !== "switchyard-stage") problems.push("rule must be 'switchyard-stage' when present");
    if (params.stage === undefined) problems.push("stage is required with rule 'switchyard-stage'");
    else problems.push(...validateSwitchyardStageParams(params.stage));
  }
  if (params.roundTrip !== undefined) {
    const r = params.roundTrip;
    if (typeof r !== "object" || r === null) problems.push("roundTrip must be an object when present");
    else {
      if (r.mode !== "after_write_gate_escalation") problems.push("roundTrip.mode must be 'after_write_gate_escalation'");
      if (!isNonNegativeInt(r.afterWriteCleanTurns)) problems.push("roundTrip.afterWriteCleanTurns must be an integer >= 0");
      if (!(isNonNegativeInt(r.maxRoundTrips) && r.maxRoundTrips >= 1)) problems.push("roundTrip.maxRoundTrips must be an integer >= 1");
    }
    if (params.switchDown === null) problems.push("roundTrip requires switchDown");
    if (params.rule !== undefined) problems.push("roundTrip is not supported with rule 'switchyard-stage'");
  }
  if (!isNonNegativeInt(params.holdToolTurns)) problems.push("holdToolTurns must be an integer >= 0");
  const esc = params.escalation;
  if (!(Number.isFinite(esc.errorSeverityThreshold) && esc.errorSeverityThreshold > 0)) problems.push("escalation.errorSeverityThreshold must be > 0");
  if (!(Number.isFinite(esc.spinThreshold) && esc.spinThreshold > 0)) problems.push("escalation.spinThreshold must be > 0");
  if (esc.atToolTurnDepth !== null && !(isNonNegativeInt(esc.atToolTurnDepth) && esc.atToolTurnDepth >= 1)) problems.push("escalation.atToolTurnDepth must be null or an integer >= 1");
  if (esc.evidence !== "untested") problems.push("escalation.evidence must be declared 'untested'");
  return problems;
}

export function initialSwitchPolicyState(params: SwitchPolicyParams): SwitchPolicyState {
  return Object.freeze({
    revision: SWITCH_POLICY_REVISION,
    currentAction: params.arm === "frontier_start_then_cheap" ? params.frontierAction : params.cheapAction,
    cleanTurnStreak: 0,
    lastSwitchToolTurnIndex: null,
    lastToolTurnIndex: 0,
    switchCount: 0,
    ...(params.rule === "switchyard-stage" ? { stageHoldRemaining: 0 } : {}),
    ...(params.switchDown?.requireObservedTools === undefined && params.switchDown?.trigger === undefined ? {} : { requiredToolObserved: false }),
    ...(params.switchDown?.trigger === undefined ? {} : { entityTrigger: initialEntityTriggerState() }),
    ...(params.roundTrip === undefined ? {} : { roundTrip: RT_IDLE }),
  });
}

const RT_IDLE: RoundTripState = Object.freeze({ phase: "idle", cleanTurnsAfterWrite: 0, returns: 0 });

function isRoundTripState(value: unknown): value is RoundTripState {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (v.phase === "idle" || v.phase === "awaiting_write" || v.phase === "awaiting_clean" || v.phase === "capped")
    && isNonNegativeInt(v.cleanTurnsAfterWrite) && isNonNegativeInt(v.returns);
}

function rtState(phase: RoundTripPhase, cleanTurnsAfterWrite: number, returns: number): RoundTripState {
  return Object.freeze({ phase, cleanTurnsAfterWrite, returns });
}

/** Results of this row's own batch (the tail of the trace-wide window). */
function currentTurnResults(row: SignalRow): readonly { readonly toolName: string; readonly isError: boolean }[] {
  const recent = row.recentToolResults ?? [];
  if (!Number.isInteger(row.toolCallsInTurn) || row.toolCallsInTurn <= 0) return [];
  return recent.slice(-Math.min(row.toolCallsInTurn, recent.length));
}

function cleanWriteSettledInTurn(row: SignalRow): boolean {
  return currentTurnResults(row).some((r) => !r.isError && ROUND_TRIP_WRITE_TOOL_PREFIXES.some((p) => r.toolName.startsWith(p)));
}

// ---------------------------------------------------------------------------
// Decision
// ---------------------------------------------------------------------------

function tierOf(action: ExactAction, params: SwitchPolicyParams): PolicyTier | null {
  if (sameAction(action, params.frontierAction)) return "frontier";
  if (sameAction(action, params.cheapAction)) return "cheap";
  return null;
}

function holdStatus(state: SwitchPolicyState, toolTurnIndex: number, params: SwitchPolicyParams): HoldStatus {
  if (state.lastSwitchToolTurnIndex === null) return { active: false, sinceToolTurn: null, heldThroughToolTurn: null };
  const heldThrough = state.lastSwitchToolTurnIndex + params.holdToolTurns;
  return {
    active: toolTurnIndex <= heldThrough,
    sinceToolTurn: state.lastSwitchToolTurnIndex,
    heldThroughToolTurn: heldThrough,
  };
}

function isCleanTurn(row: SignalRow): boolean {
  return row.errorCountInTurn === 0 && row.spinning === 0;
}

interface Context {
  readonly state: SwitchPolicyState;
  readonly row: SignalRow;
  readonly params: SwitchPolicyParams;
  readonly paramsDigest: Digest;
  readonly currentAction: ExactAction;
  readonly clean: boolean;
  readonly streak: number;
  readonly hold: HoldStatus;
  /** Windowed stage decision under `rule: "switchyard-stage"`; null for the dwell rule. */
  readonly stage: SwitchyardStageResult | null;
  /** Round-trip state after observing this row; null when `roundTrip` is not declared. */
  readonly roundTrip: RoundTripState | null;
}

/**
 * Carry the stage hold (stage rule only) and the round-trip state (declared
 * round trip only) into a next state, so existing arms stay byte-identical.
 */
function withStageHold(
  next: Omit<SwitchPolicyState, "stageHoldRemaining" | "roundTrip">,
  ctx: Context,
  roundTrip: RoundTripState | null = ctx.roundTrip,
): SwitchPolicyState {
  return Object.freeze({
    ...next,
    ...(ctx.stage === null ? {} : { stageHoldRemaining: ctx.stage.nextHoldRemaining }),
    ...(roundTrip === null ? {} : { roundTrip }),
  });
}

function base(ctx: Context, reasonCode: ContinuityReasonCode, reason: string, nextState: SwitchPolicyState): DecisionBase {
  return {
    revision: SWITCH_POLICY_REVISION,
    policyId: ctx.params.policyId,
    paramsDigest: ctx.paramsDigest,
    arm: ctx.params.arm,
    toolTurnIndex: ctx.row.toolTurnIndex,
    currentAction: ctx.currentAction,
    currentTier: tierOf(ctx.currentAction, ctx.params),
    reasonCode,
    reason,
    hold: ctx.hold,
    signalsUsed: {
      toolTurnIndex: ctx.row.toolTurnIndex,
      clean: ctx.clean,
      cleanTurnStreak: ctx.streak,
      errorSeverity: ctx.row.errorSeverity,
      spinning: ctx.row.spinning,
      actionInForceState: ctx.row.actionInForce.state,
      ...(ctx.stage === null ? {} : { stage: ctx.stage }),
      ...(ctx.roundTrip === null ? {} : { roundTrip: ctx.roundTrip }),
    },
    proposalSource: "frozen_policy_parameter",
    nextState,
  };
}

function keep(ctx: Context, reasonCode: ContinuityReasonCode, reason: string): KeepCurrentDecision {
  const nextState: SwitchPolicyState = withStageHold({
    ...ctx.state,
    currentAction: ctx.currentAction,
    cleanTurnStreak: ctx.streak,
    lastToolTurnIndex: ctx.row.toolTurnIndex,
  }, ctx);
  return { ...base(ctx, reasonCode, reason, nextState), kind: "keep_current" };
}

function abstain(ctx: Context, reasonCode: ContinuityReasonCode, reason: string, nextState: SwitchPolicyState): AbstainDecision {
  return { ...base(ctx, reasonCode, reason, nextState), kind: "abstain" };
}

function apply(
  ctx: Context,
  action: ExactAction,
  direction: ApplyProposalDecision["direction"],
  reasonCode: ContinuityReasonCode,
  reason: string,
  roundTripNext: RoundTripState | null = ctx.roundTrip,
): ApplyProposalDecision {
  const nextState: SwitchPolicyState = withStageHold({
    revision: SWITCH_POLICY_REVISION,
    currentAction: action,
    cleanTurnStreak: 0,
    lastSwitchToolTurnIndex: ctx.row.toolTurnIndex,
    lastToolTurnIndex: ctx.row.toolTurnIndex,
    switchCount: ctx.state.switchCount + 1,
  }, ctx, roundTripNext);
  const roundTripReturn = reasonCode === "round_trip_return";
  return {
    ...base(ctx, reasonCode, reason, nextState),
    kind: "apply_proposal",
    action,
    direction,
    triggerEvidence: direction === "switch_down" && ctx.stage === null && !roundTripReturn ? "dwell_counter" : "untested",
    ...(roundTripReturn ? { roundTripReturn: true as const } : {}),
  };
}

function escalationTrigger(ctx: Context): { code: ContinuityReasonCode; reason: string } | null {
  const esc = ctx.params.escalation;
  const { row } = ctx;
  if (row.errorCountInTurn > 0 && row.errorSeverity >= esc.errorSeverityThreshold) {
    return {
      code: "escalate_error_severity",
      reason: `errorSeverity ${row.errorSeverity} >= frozen threshold ${esc.errorSeverityThreshold} (untested trigger)`,
    };
  }
  if (row.spinning >= esc.spinThreshold) {
    return { code: "escalate_spin", reason: `spinning ${row.spinning} >= frozen threshold ${esc.spinThreshold} (untested trigger)` };
  }
  if (esc.atToolTurnDepth !== null && row.toolTurnIndex >= esc.atToolTurnDepth) {
    return { code: "escalate_depth", reason: `toolTurnIndex ${row.toolTurnIndex} >= frozen depth ${esc.atToolTurnDepth} (untested trigger)` };
  }
  return null;
}

/**
 * Decide at one settled tool-turn boundary. Pure; returns the carried state in
 * `nextState`. The caller (T20) owns quiescence, safety and application; this
 * function assumes the row describes a settled turn with no unresolved tools.
 */
export function decideContinuation(
  state: SwitchPolicyState,
  signals: SignalRow,
  params: SwitchPolicyParams,
): ContinuityDecision {
  if (params.switchDown?.trigger === ENTITY_READ_TRIGGER_V1) {
    // Malformed carried trigger state fails closed (observeEntityReads empties the candidates).
    const prior = isEntityTriggerState(state.entityTrigger) ? state.entityTrigger : (state.entityTrigger === undefined ? initialEntityTriggerState() : state.entityTrigger);
    const entityTrigger = observeEntityReads(prior, signals.recentToolResults ?? []);
    const fired = state.requiredToolObserved === true || entityTriggerFired(entityTrigger);
    const decision = decideContinuationCore(state, signals, params, fired);
    if (decision.nextState === state) return decision;
    return {
      ...decision,
      signalsUsed: { ...decision.signalsUsed, requiredToolObserved: fired },
      nextState: Object.freeze({ ...decision.nextState, requiredToolObserved: fired, entityTrigger }),
    };
  }
  const required = params.switchDown?.requireObservedTools;
  if (required === undefined) return decideContinuationCore(state, signals, params, true);
  const seen = state.requiredToolObserved === true || requiredToolSettled(signals, required);
  const decision = decideContinuationCore(state, signals, params, seen);
  // Early abstentions (invalid params, out-of-order row) carry the prior state unchanged.
  if (decision.nextState === state) return decision;
  return {
    ...decision,
    signalsUsed: { ...decision.signalsUsed, requiredToolObserved: seen },
    nextState: Object.freeze({ ...decision.nextState, requiredToolObserved: seen }),
  };
}

/** A clean settled result of any required tool in this row's recent window (the window ends with this turn). */
function requiredToolSettled(row: SignalRow, required: readonly string[]): boolean {
  return (row.recentToolResults ?? []).some((result) => !result.isError && required.includes(result.toolName));
}

function requiredDescription(switchDown: SwitchDownParams): string {
  return switchDown.trigger !== undefined
    ? `trigger ${switchDown.trigger} (identity resolution + entity-record read in the identified domain)`
    : `a successful result of [${(switchDown.requireObservedTools ?? []).join(", ")}]`;
}

function decideContinuationCore(
  state: SwitchPolicyState,
  signals: SignalRow,
  params: SwitchPolicyParams,
  requiredToolObserved: boolean,
): ContinuityDecision {
  const paramsDigest = switchPolicyParamsDigest(params);
  const row = signals;
  const problems = validateSwitchPolicyParams(params);
  const observed = row.actionInForce;
  const stage = problems.length === 0 && params.rule === "switchyard-stage" && params.stage !== undefined
    && Number.isInteger(row.toolTurnIndex) && row.toolTurnIndex > state.lastToolTurnIndex
    ? decideSwitchyardStage(row, params.stage, state.stageHoldRemaining ?? 0)
    : null;
  const clean = stage === null ? isCleanTurn(row) : stage.decision !== "capable";

  // Context before any resync, used only by the early abstentions below.
  const stale: Context = {
    state, row, params, paramsDigest,
    currentAction: state.currentAction,
    clean,
    streak: state.cleanTurnStreak,
    hold: holdStatus(state, row.toolTurnIndex, params),
    stage,
    roundTrip: null,
  };

  if (problems.length > 0) {
    // §17: a proposal outside the legal table gets its own code so the record
    // distinguishes "policy would select what the cascade did not choose"
    // from a malformed parameter set.
    const legality = problems.filter((p) => p.includes("not in the legal table"));
    if (legality.length > 0) {
      return abstain(stale, "proposal_not_legal", `proposal outside legal table: ${legality.join("; ")}`, state);
    }
    return abstain(stale, "invalid_params", `invalid params: ${problems.join("; ")}`, state);
  }
  if (!Number.isInteger(row.toolTurnIndex) || row.toolTurnIndex <= state.lastToolTurnIndex) {
    return abstain(
      stale,
      "out_of_order_row",
      `toolTurnIndex ${row.toolTurnIndex} is not after last processed ${state.lastToolTurnIndex}`,
      state,
    );
  }

  // Round trip (declared only). Unknown/malformed carried state fails closed:
  // treated as capped, so no return can be proposed this task.
  const rtParams = params.roundTrip ?? null;
  const rtMalformed = rtParams !== null && !isRoundTripState(state.roundTrip);
  const rtPrior: RoundTripState | null = rtParams === null ? null
    : rtMalformed ? rtState("capped", 0, rtParams.maxRoundTrips) : state.roundTrip!;
  const writeSettled = rtParams === null ? false : cleanWriteSettledInTurn(row);

  // Reconcile belief with the observed action in force. Unknown proceeds on
  // belief (recorded in signalsUsed); a contradicting known action is a
  // foreign switch: abstain this turn, adopt it, and start a hold so the policy
  // does not immediately reverse someone else's decision.
  if (observed.state === "known" && !sameAction(observed.value, state.currentAction)) {
    const tier = tierOf(observed.value, params);
    if (tier === null) {
      return abstain(
        stale,
        "current_action_outside_policy",
        `observed action ${observed.value.providerId}/${observed.value.modelId}@${observed.value.effort} is neither this policy's frontier nor cheap action`,
        Object.freeze({ ...state, lastToolTurnIndex: row.toolTurnIndex }),
      );
    }
    // Arm the round trip only on an adopted cheap -> frontier change (the write gate's escalation path).
    let rtAdopted: RoundTripState | null = null;
    if (rtParams !== null && rtPrior !== null) {
      const priorTier = tierOf(state.currentAction, params);
      if (rtPrior.phase === "capped") rtAdopted = rtPrior;
      else if (tier === "frontier" && priorTier === "cheap") {
        rtAdopted = rtPrior.returns >= rtParams.maxRoundTrips
          ? rtState("capped", 0, rtPrior.returns)
          : rtState(writeSettled ? "awaiting_clean" : "awaiting_write", 0, rtPrior.returns);
      } else rtAdopted = rtState("idle", 0, rtPrior.returns);
    }
    const resynced: SwitchPolicyState = Object.freeze({
      revision: SWITCH_POLICY_REVISION,
      currentAction: observed.value,
      cleanTurnStreak: 0,
      lastSwitchToolTurnIndex: row.toolTurnIndex,
      lastToolTurnIndex: row.toolTurnIndex,
      switchCount: state.switchCount,
      ...(stage === null ? {} : { stageHoldRemaining: stage.nextHoldRemaining }),
      ...(rtAdopted === null ? {} : { roundTrip: rtAdopted }),
    });
    return abstain(
      { ...stale, currentAction: observed.value, streak: 0, hold: holdStatus(resynced, row.toolTurnIndex, params), roundTrip: rtAdopted },
      "action_in_force_mismatch",
      `observed ${tier} action in force differs from policy belief; adopted observed action and started hold`,
      resynced,
    );
  }

  const currentAction = state.currentAction;
  const tier = tierOf(currentAction, params);
  const streak = clean ? state.cleanTurnStreak + 1 : 0;
  // Advance the round trip on this (frontier) row: the escalated write settling, then clean turns.
  let rtObserved: RoundTripState | null = rtPrior;
  let rtWriteJustSettled = false;
  if (rtPrior !== null && tier === "frontier") {
    if (rtPrior.phase === "awaiting_write" && writeSettled) {
      rtObserved = rtState("awaiting_clean", 0, rtPrior.returns);
      rtWriteJustSettled = true;
    } else if (rtPrior.phase === "awaiting_clean") {
      rtObserved = rtState("awaiting_clean", clean ? rtPrior.cleanTurnsAfterWrite + 1 : 0, rtPrior.returns);
    }
  }
  const ctx: Context = { ...stale, currentAction, streak, roundTrip: rtObserved };

  if (tier === null) {
    return abstain(
      ctx,
      "current_action_outside_policy",
      "policy state holds an action that is neither its frontier nor cheap action",
      Object.freeze({ ...state, lastToolTurnIndex: row.toolTurnIndex }),
    );
  }

  if (tier === "cheap") {
    // Escalation is exempt from the hold: adequacy first (§17, §19.1).
    const trigger = escalationTrigger(ctx);
    if (trigger !== null) return apply(ctx, params.frontierAction, "escalate", trigger.code, trigger.reason);
    if (stage !== null && stage.decision === "capable") {
      const code: ContinuityReasonCode = stage.source === "dimensions"
        ? "escalate_stage_dimensions"
        : stage.source === "hold" ? "escalate_stage_hold" : "escalate_stage_override";
      return apply(ctx, params.frontierAction, "escalate", code, `windowed stage decision capable via ${stage.source}, signed score ${stage.signedScore.toFixed(4)}: ${stage.reason} (untested τ² port of Switchyard)`);
    }
    return keep(ctx, "no_trigger", "cheap action in force; no frozen escalation trigger fired");
  }

  // tier === "frontier"
  if (params.switchDown === null) {
    return keep(ctx, "frontier_terminal", "one-way arm: frontier action is terminal");
  }
  if (rtParams !== null && rtObserved !== null) {
    if (rtMalformed) {
      return keep(ctx, "round_trip_state_unknown", "declared round trip but carried round-trip state is missing or malformed; failing closed (capped, no return this task)");
    }
    if (rtObserved.phase === "awaiting_write" || rtObserved.phase === "awaiting_clean") {
      if (!clean) {
        return keep(ctx, "turn_not_clean", `turn had errors (${row.errorCountInTurn}) or spin (${row.spinning}); round-trip clean count reset`);
      }
      if (rtObserved.phase === "awaiting_write") {
        return keep(ctx, "round_trip_awaiting_write", "round trip armed by an adopted escalation; no clean write result settled on the frontier yet");
      }
      const n = rtParams.afterWriteCleanTurns;
      if (rtWriteJustSettled && n > 0) {
        return keep(ctx, "round_trip_write_settled", `escalated write settled cleanly on the frontier; awaiting ${n} further clean frontier turn(s)`);
      }
      if (rtObserved.cleanTurnsAfterWrite < n) {
        return keep(ctx, "round_trip_dwell_not_met", `clean frontier turns after the write ${rtObserved.cleanTurnsAfterWrite} < declared ${n}`);
      }
      if (row.actionInForce.state !== "known") {
        return keep(ctx, "round_trip_state_unknown", `action in force is ${row.actionInForce.state}; round-trip return requires an observed frontier action (fail closed)`);
      }
      if (!requiredToolObserved) {
        return keep(ctx, "awaiting_required_tool", `round-trip return due but ${requiredDescription(params.switchDown)} not observed yet`);
      }
      return apply(
        ctx,
        params.cheapAction,
        "switch_down",
        "round_trip_return",
        `declared round trip ${rtObserved.returns + 1}/${rtParams.maxRoundTrips}: escalated write settled and ${rtObserved.cleanTurnsAfterWrite} clean frontier turn(s) >= ${n}; policy hold bypassed (hold active: ${ctx.hold.active}); proposing frozen cheap action`,
        rtState("idle", 0, rtObserved.returns + 1),
      );
    }
  }
  if (!clean && stage !== null) {
    return keep(ctx, "stage_not_efficient", `windowed stage decision capable via ${stage.source}, signed score ${stage.signedScore.toFixed(4)}; streak reset`);
  }
  if (!clean) {
    return keep(ctx, "turn_not_clean", `turn had errors (${row.errorCountInTurn}) or spin (${row.spinning}); dwell reset`);
  }
  if (streak < params.switchDown.afterCleanToolTurns) {
    return keep(ctx, "dwell_not_met", `clean streak ${streak} < dwell ${params.switchDown.afterCleanToolTurns}`);
  }
  if (ctx.hold.active) {
    return keep(ctx, "hold_active", `dwell met but hold since turn ${ctx.hold.sinceToolTurn} suppresses switch-down through turn ${ctx.hold.heldThroughToolTurn}`);
  }
  if (!requiredToolObserved) {
    return keep(ctx, "awaiting_required_tool", `dwell met but ${requiredDescription(params.switchDown)} not observed yet`);
  }
  if (stage !== null) {
    return apply(
      ctx,
      params.cheapAction,
      "switch_down",
      "switch_down_stage_met",
      `windowed stage decision not capable on ${streak} consecutive turns >= ${params.switchDown.afterCleanToolTurns}; proposing frozen cheap action`,
    );
  }
  return apply(
    ctx,
    params.cheapAction,
    "switch_down",
    "switch_down_dwell_met",
    `clean streak ${streak} >= dwell ${params.switchDown.afterCleanToolTurns}; proposing frozen cheap action`,
  );
}

/** Offline replay: thread state through every row in order. Used by tests and later by T21 analysis. */
export function replaySwitchPolicy(
  rows: readonly SignalRow[],
  params: SwitchPolicyParams,
  initial: SwitchPolicyState = initialSwitchPolicyState(params),
): readonly ContinuityDecision[] {
  const decisions: ContinuityDecision[] = [];
  let state = initial;
  for (const row of rows) {
    const decision = decideContinuation(state, row, params);
    decisions.push(decision);
    state = decision.nextState;
  }
  return decisions;
}

// ---------------------------------------------------------------------------
// Carry-state reconciliation (the boundary owns application, not the policy)
// ---------------------------------------------------------------------------

/**
 * State to carry after the boundary reported whether a decision was applied.
 * `decision.nextState` on `apply_proposal` assumes the switch happened; when
 * the gate kept/abstained or the transactional application rejected/failed,
 * the policy must keep believing the prior action is in force, keep counting
 * its clean streak, and must not start a hold or count a switch.
 */
export function reconcileSwitchPolicyState(
  prior: SwitchPolicyState,
  decision: ContinuityDecision,
  applied: boolean,
): SwitchPolicyState {
  if (decision.kind !== "apply_proposal") return decision.nextState;
  if (applied) return decision.nextState;
  return Object.freeze({
    revision: SWITCH_POLICY_REVISION,
    currentAction: decision.currentAction,
    cleanTurnStreak: decision.signalsUsed.cleanTurnStreak,
    lastSwitchToolTurnIndex: prior.lastSwitchToolTurnIndex,
    lastToolTurnIndex: decision.toolTurnIndex,
    switchCount: prior.switchCount,
    ...(decision.nextState.stageHoldRemaining === undefined ? {} : { stageHoldRemaining: decision.nextState.stageHoldRemaining }),
    ...(decision.nextState.requiredToolObserved === undefined ? {} : { requiredToolObserved: decision.nextState.requiredToolObserved }),
    ...(decision.nextState.entityTrigger === undefined ? {} : { entityTrigger: decision.nextState.entityTrigger }),
    ...(decision.signalsUsed.roundTrip === undefined ? {} : { roundTrip: decision.signalsUsed.roundTrip }),
  });
}

// ---------------------------------------------------------------------------
// Serialization (params.json) — structural parse, then semantic validation
// ---------------------------------------------------------------------------

function obj(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError(`${path} must be an object`);
  return value as Record<string, unknown>;
}

function parseAction(value: unknown, path: string): ExactAction {
  const o = obj(value, path);
  for (const field of ["providerId", "modelId", "effort"] as const) {
    if (typeof o[field] !== "string" || (o[field] as string).length === 0) throw new TypeError(`${path}.${field} must be a non-empty string`);
  }
  // Never pass an unknown effort label through to Phi (it would be clamped or rejected at apply time).
  if (!(EFFORT_LEVELS as readonly string[]).includes(o.effort as string)) {
    throw new TypeError(`${path}.effort must be one of ${EFFORT_LEVELS.join("|")}, got ${JSON.stringify(o.effort)}`);
  }
  return Object.freeze({ providerId: o.providerId as string, modelId: o.modelId as string, effort: o.effort as ExactAction["effort"] });
}

function finiteOrNull(value: unknown, path: string): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) throw new TypeError(`${path} must be a finite number or null`);
  return value;
}

function parseRoundTrip(value: unknown): RoundTripParams {
  const r = obj(value, "policy.roundTrip");
  return Object.freeze({
    mode: r.mode as RoundTripParams["mode"],
    afterWriteCleanTurns: r.afterWriteCleanTurns as number,
    maxRoundTrips: r.maxRoundTrips as number,
  });
}

/**
 * Parse serialized `SwitchPolicyParams` (e.g. the `policy` member of a
 * continuity params.json). Throws on structural or semantic problems; never
 * fills a missing field with a default.
 */
export function parseSwitchPolicyParams(raw: unknown): SwitchPolicyParams {
  const o = obj(raw, "policy");
  if (!Array.isArray(o.legalActions)) throw new TypeError("policy.legalActions must be an array");
  const esc = obj(o.escalation, "policy.escalation");
  const switchDown = o.switchDown === null ? null : obj(o.switchDown, "policy.switchDown");
  const params: SwitchPolicyParams = Object.freeze({
    revision: o.revision as typeof SWITCH_POLICY_REVISION,
    policyId: o.policyId as string,
    arm: o.arm as SwitchArm,
    frontierAction: parseAction(o.frontierAction, "policy.frontierAction"),
    cheapAction: parseAction(o.cheapAction, "policy.cheapAction"),
    legalActions: Object.freeze(o.legalActions.map((action, index) => parseAction(action, `policy.legalActions[${index}]`))),
    switchDown: switchDown === null
      ? null
      : Object.freeze({
        afterCleanToolTurns: switchDown.afterCleanToolTurns as number,
        ...(switchDown.requireObservedTools === undefined ? {} : {
          requireObservedTools: Array.isArray(switchDown.requireObservedTools)
            ? Object.freeze([...switchDown.requireObservedTools]) as readonly string[]
            : switchDown.requireObservedTools as readonly string[],
        }),
        ...(switchDown.trigger === undefined ? {} : { trigger: switchDown.trigger as SwitchDownTrigger }),
      }),
    escalation: Object.freeze({
      errorSeverityThreshold: esc.errorSeverityThreshold as number,
      spinThreshold: esc.spinThreshold as number,
      atToolTurnDepth: finiteOrNull(esc.atToolTurnDepth, "policy.escalation.atToolTurnDepth"),
      evidence: esc.evidence as "untested",
    }),
    holdToolTurns: o.holdToolTurns as number,
    ...(o.rule === undefined ? {} : { rule: o.rule as "switchyard-stage" }),
    ...(o.stage === undefined ? {} : { stage: parseSwitchyardStageParams(o.stage, "policy.stage") }),
    ...(o.roundTrip === undefined ? {} : { roundTrip: parseRoundTrip(o.roundTrip) }),
  });
  const problems = validateSwitchPolicyParams(params);
  if (problems.length > 0) throw new TypeError(`invalid switch policy params: ${problems.join("; ")}`);
  return params;
}
