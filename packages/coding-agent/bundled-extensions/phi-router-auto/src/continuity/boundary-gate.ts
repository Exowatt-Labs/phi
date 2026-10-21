/**
 * Continuity gate at the tool-turn boundary.
 *
 * Pure orchestration: given a quiescence observation, the current exact action,
 * the settled tool-turn signals, a continuation policy and a cost input, it
 * evaluates the §19.1 continuity decision and (only then) drives the caller's
 * existing transactional application. It chooses no action itself, performs no
 * I/O, and holds no mutable state — the caller threads `BoundaryGateState`.
 *
 * Contract authority: docs/spec/continuity-and-caching.md §17.1 (a tool turn is
 * quiescent only once every declared call has settled; `awaiting_tools` is not
 * quiescence), §18 (the first cold prefill in the switch path is counted exactly
 * once; quality constraints are evaluated before cost preference) and §19.1
 * (record proposal, current action, estimates, applied hold, reason, safe
 * boundary and eventual outcome).
 */

import type { ExactAction } from "../contracts/core.ts";
import {
  decideContinuity,
  type ContinuityDecision,
  type ContinuityEconomics,
  type CostAmount,
  type CurrentAdequacy,
  type QualityEstimate,
  type SafeBoundary,
  type TrajectoryCost,
} from "../optimization/continuity/gate.ts";
import { exactActionKey } from "../optimization/types.ts";
import type { StageHoldState } from "../optimization/continuity/stage.ts";
import type { SignalRow } from "./execution-signals.ts";
import {
  decideContinuation,
  initialSwitchPolicyState,
  reconcileSwitchPolicyState,
  switchPolicyParamsDigest,
  type ContinuityDecision as SwitchPolicyDecision,
  type SwitchPolicyParams,
  type SwitchPolicyState,
} from "./switch-policy.ts";

export const BOUNDARY_GATE_REVISION = "continuity-boundary-gate/v1" as const;

/** Policy id this gate runs behind. The frozen flag-driven policies are unaffected. */
export const BOUNDARY_GATE_POLICY_ID = "continuity-boundary-gate-v1" as const;

/* ------------------------------------------------------------------ *
 * Quiescence (§17.1)
 * ------------------------------------------------------------------ */

export type BoundaryQuiescence =
  /** Every declared tool call of the completed assistant turn settled with a known receipt. */
  | {
      readonly kind: "quiescent";
      readonly completedToolTurnIndex: number;
      readonly issuingAction: ExactAction;
      readonly issuingToolCallIds: readonly string[];
      readonly receipt: string;
    }
  /** At least one declared call is still owned by the issuing turn: never a switch point. */
  | { readonly kind: "awaiting_tools"; readonly pendingToolCallIds: readonly string[] }
  | { readonly kind: "not_quiescent"; readonly reason: string };

/** The subset of an observed boundary status this gate needs; structural on purpose. */
export interface BoundaryStatusLike {
  readonly kind: string;
  readonly proposal?: ExactAction;
  readonly issuingAction?: ExactAction;
  readonly issuingToolCallIds?: readonly string[];
  readonly completedToolBatches?: number;
  readonly pendingToolCallIds?: readonly string[];
  readonly reason?: string;
}

/**
 * Map an observed tool-boundary status onto gate quiescence. Only an explicitly
 * ready/quiescent status with a known issuing action is a switch point; every
 * other status (including `awaiting_tools`) is not.
 */
export function quiescenceFromStatus(status: BoundaryStatusLike, receipt: string): BoundaryQuiescence {
  if (status.kind === "awaiting_tools") {
    return { kind: "awaiting_tools", pendingToolCallIds: [...(status.pendingToolCallIds ?? [])] };
  }
  if (status.kind !== "ready" && status.kind !== "quiescent") {
    return {
      kind: "not_quiescent",
      reason: status.reason === undefined ? `boundary status ${status.kind} is not a settled tool turn` : `boundary status ${status.kind}: ${status.reason}`,
    };
  }
  if (status.issuingAction === undefined) {
    return { kind: "not_quiescent", reason: "settled tool turn has no known issuing action" };
  }
  if (status.completedToolBatches === undefined || !Number.isInteger(status.completedToolBatches) || status.completedToolBatches < 0) {
    return { kind: "not_quiescent", reason: "settled tool turn has unknown completedToolBatches (not imputed)" };
  }
  return {
    kind: "quiescent",
    completedToolTurnIndex: status.completedToolBatches,
    issuingAction: status.issuingAction,
    issuingToolCallIds: [...(status.issuingToolCallIds ?? [])],
    receipt,
  };
}

function safeBoundaryOf(quiescence: BoundaryQuiescence): SafeBoundary {
  if (quiescence.kind === "quiescent") {
    return { state: "safe", boundary: "completed_tool", receipt: quiescence.receipt };
  }
  if (quiescence.kind === "awaiting_tools") {
    return {
      state: "unsafe",
      reason: `awaiting_tools is not quiescence: ${quiescence.pendingToolCallIds.length} declared tool call(s) unsettled`,
    };
  }
  return { state: "unsafe", reason: quiescence.reason };
}

/* ------------------------------------------------------------------ *
 * Continuation policy (structural; reconciles with T19 switch-policy)
 * ------------------------------------------------------------------ */

export interface ContinuationPolicyState {
  readonly currentAction: ExactAction;
  readonly previousAction: ExactAction | null;
  /** 1-based index of the boundary being evaluated. */
  readonly callIndex: number;
  readonly switchedAtCall: number | null;
  readonly switches: number;
}

export type ContinuationProposalKind = "keep_current" | "apply_proposal" | "abstain";

export interface ContinuationProposal {
  readonly kind: ContinuationProposalKind;
  readonly action?: ExactAction;
  readonly reason: string;
  /**
   * The policy's own quality estimate for its proposal. `undefined` means the
   * policy supplies none and the caller's `proposedQuality` is used; `null` is
   * an explicit "unknown", which makes the gate abstain on an adequate current
   * action rather than favor the switch.
   */
  readonly proposedQuality?: QualityEstimate | null;
  readonly proposedQualitySource?: string;
  /**
   * Set when the policy's escalation trigger fired: the policy declares the
   * current action inadequate (frozen, untested trigger), so the gate's
   * capability path applies and economics cannot veto (§17, §19.1).
   */
  readonly currentInadequateReason?: string;
  /**
   * L-RT declared round-trip return (switch-policy `roundTripReturn`): for this
   * proposal only, the gate ignores its dwell and reversal margin (switchedAtCall
   * and previousAction are withheld from `decideContinuity`). Quality, safety and
   * `minimumUsdBenefit` still apply. Recorded as `policyDetail.hysteresisBypass`.
   */
  readonly bypassHysteresis?: "declared_round_trip";
  /** Policy-specific fields echoed verbatim into the §19.1 record (hold, reason code, digest). */
  readonly detail?: Readonly<Record<string, unknown>>;
}

/**
 * Minimal structural view of the switch policy. `src/continuity/switch-policy.ts`
 * (T19) exposes `decideContinuation(state, signals, params)`; wrap its frozen
 * params in a closure to satisfy this interface. No import coupling either way.
 */
export interface ContinuationPolicyLike {
  decide(state: ContinuationPolicyState, signals: SignalRow | null): ContinuationProposal;
  /**
   * Called exactly once after every `decide`, with what the boundary actually
   * did. A stateful policy must commit its carried state here, not in
   * `decide`: a gated-off or rejected proposal did not change the action.
   */
  settle?(applied: AppliedResult): void;
}

/* ------------------------------------------------------------------ *
 * Cost inputs: cold prefill counted exactly once (§18)
 * ------------------------------------------------------------------ */

/**
 * The first cold prefill in the switch path. The gate composes it into the
 * switch trajectory's `uncachedPrefill` category, so a second generic
 * lost-cache penalty is structurally impossible for callers of this gate.
 */
export interface ColdPrefillOnce {
  readonly kind: "cold" | "warm_reuse";
  readonly usd: number | null;
  readonly ms: number | null;
  readonly usdUncertainty: number;
  readonly msUncertainty: number;
  readonly source: string;
}

export interface BoundaryCostInputs {
  readonly stayCost: TrajectoryCost;
  /** Switch cost with `uncachedPrefill` deliberately absent; the gate supplies it once. */
  readonly switchCostExcludingColdPrefill: Omit<TrajectoryCost, "uncachedPrefill">;
  readonly coldPrefill: ColdPrefillOnce;
}

export type BoundaryCostSource = (
  proposal: ExactAction,
  current: ExactAction,
  signals: SignalRow | null,
) => BoundaryCostInputs;

function coldPrefillAmount(coldPrefill: ColdPrefillOnce): CostAmount {
  return {
    usd: coldPrefill.usd,
    ms: coldPrefill.ms,
    usdUncertainty: coldPrefill.usdUncertainty,
    msUncertainty: coldPrefill.msUncertainty,
  };
}

function composeSwitchCost(costs: BoundaryCostInputs): TrajectoryCost {
  if (Object.hasOwn(costs.switchCostExcludingColdPrefill as object, "uncachedPrefill")) {
    throw new TypeError("switchCostExcludingColdPrefill must omit uncachedPrefill; the gate counts cold prefill exactly once (§18)");
  }
  return { ...costs.switchCostExcludingColdPrefill, uncachedPrefill: coldPrefillAmount(costs.coldPrefill) };
}

/* ------------------------------------------------------------------ *
 * Hold state and signal summary (§19.1 record)
 * ------------------------------------------------------------------ */

export interface BoundaryHoldState {
  readonly minimumDwellCalls: number;
  readonly switchedAtCall: number | null;
  readonly callsSinceSwitch: number | null;
  readonly dwellHeld: boolean;
  /** Stage's own capable-hold, carried verbatim from the signals when present (§19.2). */
  readonly stageHold: StageHoldState | null;
}

export interface BoundarySignalSummary {
  readonly toolTurnIndex: number;
  readonly toolCallsInTurn: number;
  readonly errorCountInTurn: number;
  /** Measurement-only count of result bodies carrying an error shape; absent on rows written before it existed. */
  readonly bodyErrorCount: number;
  readonly errorSeverity: number;
  readonly modelAttributedErrorCount: number;
  readonly consecutiveErrorTurns: number;
  readonly spinning: number;
  readonly exploring: number;
  readonly productionIntensity: number;
  readonly compactionInTurn: boolean;
  readonly cleanVerifierPassInTurn: boolean;
  readonly carriedUnsettledTurns: number;
  readonly stageDecision: string;
  readonly stageSource: string;
}

function summarizeSignals(signals: SignalRow | null): BoundarySignalSummary | null {
  if (signals === null) return null;
  return {
    toolTurnIndex: signals.toolTurnIndex,
    toolCallsInTurn: signals.toolCallsInTurn,
    errorCountInTurn: signals.errorCountInTurn,
    bodyErrorCount: signals.bodyErrorCount,
    errorSeverity: signals.errorSeverity,
    modelAttributedErrorCount: signals.modelAttributedErrorCount,
    consecutiveErrorTurns: signals.consecutiveErrorTurns,
    spinning: signals.spinning,
    exploring: signals.exploring,
    productionIntensity: signals.productionIntensity,
    compactionInTurn: signals.compactionInTurn,
    cleanVerifierPassInTurn: signals.cleanVerifierPassInTurn,
    carriedUnsettledTurns: signals.carriedUnsettledTurns,
    stageDecision: signals.stage.decision,
    stageSource: signals.stage.source,
  };
}

/**
 * Declared heuristic adequacy derivation from settled-turn signals. Model
 * attribution comes from the producer-declared error origin (§19.3): a tool,
 * environment or provider failure never by itself marks the current action
 * inadequate. These are not calibrated probabilities.
 */
export function adequacyFromSignals(
  signals: SignalRow | null,
  options: { readonly adequateQuality: QualityEstimate; readonly consecutiveErrorTurnLimit?: number },
): CurrentAdequacy {
  if (signals === null) return { state: "unknown", reason: "no settled tool-turn signals were extracted for this boundary" };
  const limit = options.consecutiveErrorTurnLimit ?? 2;
  if (signals.modelAttributedErrorCount > 0) {
    return {
      state: "inadequate",
      reason: `${signals.modelAttributedErrorCount} model-attributed error(s) in settled tool turn ${signals.toolTurnIndex}`,
    };
  }
  if (signals.consecutiveErrorTurns >= limit) {
    return {
      state: "inadequate",
      reason: `${signals.consecutiveErrorTurns} consecutive errored tool turns reached the declared limit ${limit}`,
    };
  }
  return {
    state: "adequate",
    reason: `settled tool turn ${signals.toolTurnIndex} reported no model-attributed failure`,
    quality: options.adequateQuality,
  };
}

/* ------------------------------------------------------------------ *
 * Gate state, record and outcome
 * ------------------------------------------------------------------ */

export interface BoundaryGateState {
  /** Count of quiescent boundaries evaluated so far; the gate increments it. */
  readonly callIndex: number;
  readonly switchedAtCall: number | null;
  readonly previousAction: ExactAction | null;
  readonly minimumDwellCalls: number;
  readonly switches: number;
}

export function initialBoundaryGateState(minimumDwellCalls: number): BoundaryGateState {
  if (!Number.isInteger(minimumDwellCalls) || minimumDwellCalls < 0) {
    throw new RangeError("minimumDwellCalls must be a non-negative integer");
  }
  return Object.freeze({ callIndex: 0, switchedAtCall: null, previousAction: null, minimumDwellCalls, switches: 0 });
}

export type AppliedResult =
  | { readonly kind: "none"; readonly reason: string }
  | { readonly kind: "applied"; readonly action: ExactAction }
  | { readonly kind: "rejected"; readonly reason: string }
  | { readonly kind: "failed"; readonly reason: string };

export interface BoundaryDecisionRecord {
  readonly revision: typeof BOUNDARY_GATE_REVISION;
  readonly policyId: string;
  /** Digest of the loaded params.json the decision ran under; null when none was supplied. */
  readonly paramsDigest: string | null;
  /** Policy-specific detail (e.g. T19 reason code, hold, params digest). */
  readonly policyDetail: Readonly<Record<string, unknown>> | null;
  readonly proposedQuality: QualityEstimate | null;
  readonly proposedQualitySource: string | null;
  readonly callIndex: number;
  readonly toolTurnIndex: number | null;
  readonly quiescence: BoundaryQuiescence["kind"];
  readonly safeBoundary: SafeBoundary;
  readonly current: ExactAction;
  readonly proposal: ExactAction | null;
  readonly policyKind: ContinuationProposalKind | "not_consulted";
  readonly policyReason: string;
  readonly adequacy: CurrentAdequacy["state"];
  readonly adequacyReason: string;
  readonly signals: BoundarySignalSummary | null;
  readonly hold: BoundaryHoldState;
  readonly coldPrefill: (ColdPrefillOnce & { readonly countedOnce: true }) | null;
  readonly gate: ContinuityDecision | null;
  readonly reason: string;
  readonly applied: AppliedResult;
}

export interface BoundaryOutcome {
  readonly record: BoundaryDecisionRecord;
  readonly nextState: BoundaryGateState;
}

export type BoundaryApplication = (
  proposal: ExactAction,
  current: ExactAction,
  issuingToolCallIds: readonly string[],
) => Promise<{ readonly kind: "applied" } | { readonly kind: "rejected"; readonly reason: string }>;

export interface BoundaryGateContext {
  readonly policyId?: string;
  readonly paramsDigest?: string;
  readonly state: BoundaryGateState;
  readonly quiescence: BoundaryQuiescence;
  readonly currentAction: ExactAction;
  readonly signals: SignalRow | null;
  readonly policy: ContinuationPolicyLike;
  readonly adequacy: CurrentAdequacy;
  readonly proposedQuality: QualityEstimate | null;
  readonly economics: ContinuityEconomics;
  readonly costs: BoundaryCostSource;
  /** The caller's existing transactional application path; invoked only on `switch`. */
  readonly apply: BoundaryApplication;
}

function holdState(state: BoundaryGateState, callIndex: number, signals: SignalRow | null, dwellHeld: boolean): BoundaryHoldState {
  return {
    minimumDwellCalls: state.minimumDwellCalls,
    switchedAtCall: state.switchedAtCall,
    callsSinceSwitch: state.switchedAtCall === null ? null : callIndex - state.switchedAtCall,
    dwellHeld,
    stageHold: signals === null ? null : signals.stage.nextHold,
  };
}

function record(fields: Omit<BoundaryDecisionRecord, "revision">): BoundaryDecisionRecord {
  return Object.freeze({ revision: BOUNDARY_GATE_REVISION, ...fields });
}

/**
 * Evaluate one tool-turn boundary. A non-quiescent boundary never consults the
 * policy and never applies anything; a quiescent boundary runs the policy, then
 * `decideContinuity` (quality constraint first, then cost with the cold prefill
 * counted once, then the hysteresis margin), then — only on `switch` — the
 * caller's transactional application path.
 */
export async function evaluateBoundary(ctx: BoundaryGateContext): Promise<BoundaryOutcome> {
  const policyId = ctx.policyId ?? BOUNDARY_GATE_POLICY_ID;
  const paramsDigest = ctx.paramsDigest ?? null;
  const state = ctx.state;
  const safeBoundary = safeBoundaryOf(ctx.quiescence);
  const signals = ctx.signals;

  if (ctx.quiescence.kind !== "quiescent") {
    const reason = ctx.quiescence.kind === "awaiting_tools"
      ? `no switch attempted: ${ctx.quiescence.pendingToolCallIds.length} declared tool call(s) still unsettled (awaiting_tools is not quiescence)`
      : `no switch attempted: ${ctx.quiescence.reason}`;
    return {
      record: record({
        policyId,
        paramsDigest,
        policyDetail: null,
        proposedQuality: null,
        proposedQualitySource: null,
        callIndex: state.callIndex,
        toolTurnIndex: signals?.toolTurnIndex ?? null,
        quiescence: ctx.quiescence.kind,
        safeBoundary,
        current: ctx.currentAction,
        proposal: null,
        policyKind: "not_consulted",
        policyReason: "policy is not consulted outside a settled tool-turn boundary",
        adequacy: ctx.adequacy.state,
        adequacyReason: ctx.adequacy.reason,
        signals: summarizeSignals(signals),
        hold: holdState(state, state.callIndex, signals, false),
        coldPrefill: null,
        gate: null,
        reason,
        applied: { kind: "none", reason },
      }),
      nextState: state,
    };
  }

  // One source of truth: the boundary index IS the settled tool-turn index of
  // the signal row the policy hold counts. Without a row no tool turn is
  // consumed, so neither dwell nor hold advances. Never moves backwards.
  const callIndex = signals === null ? state.callIndex : Math.max(state.callIndex + 1, signals.toolTurnIndex);
  const advanced: BoundaryGateState = Object.freeze({ ...state, callIndex });
  const policyState: ContinuationPolicyState = {
    currentAction: ctx.currentAction,
    previousAction: state.previousAction,
    callIndex,
    switchedAtCall: state.switchedAtCall,
    switches: state.switches,
  };
  const proposal = ctx.policy.decide(policyState, signals);
  const settle = (outcome: BoundaryOutcome): BoundaryOutcome => {
    ctx.policy.settle?.(outcome.record.applied);
    return outcome;
  };
  const adequacy: CurrentAdequacy = proposal.kind === "apply_proposal" && proposal.currentInadequateReason !== undefined
    ? { state: "inadequate", reason: `policy escalation: ${proposal.currentInadequateReason}` }
    : ctx.adequacy;
  const proposedQuality = proposal.proposedQuality !== undefined ? proposal.proposedQuality : ctx.proposedQuality;
  const proposedQualitySource = proposal.proposedQuality !== undefined
    ? proposal.proposedQualitySource ?? "policy"
    : ctx.proposedQuality === null ? null : "caller";
  const base = {
    policyId,
    paramsDigest,
    policyDetail: proposal.bypassHysteresis === undefined
      ? proposal.detail ?? null
      : { ...(proposal.detail ?? {}), hysteresisBypass: proposal.bypassHysteresis },
    callIndex,
    toolTurnIndex: signals?.toolTurnIndex ?? null,
    quiescence: "quiescent" as const,
    safeBoundary,
    current: ctx.currentAction,
    adequacy: adequacy.state,
    adequacyReason: adequacy.reason,
    signals: summarizeSignals(signals),
    policyReason: proposal.reason,
  };

  if (proposal.kind !== "apply_proposal" || proposal.action === undefined) {
    const reason = proposal.kind === "apply_proposal"
      ? "policy returned apply_proposal without an exact action; treated as abstention"
      : `policy ${proposal.kind}: ${proposal.reason}`;
    return settle({
      record: record({
        ...base,
        proposedQuality: null,
        proposedQualitySource: null,
        proposal: proposal.action ?? null,
        policyKind: proposal.kind === "apply_proposal" ? "abstain" : proposal.kind,
        hold: holdState(state, callIndex, signals, false),
        coldPrefill: null,
        gate: null,
        reason,
        applied: { kind: "none", reason },
      }),
      nextState: advanced,
    });
  }

  const target = proposal.action;
  const costs = ctx.costs(target, ctx.currentAction, signals);
  const switchCost = composeSwitchCost(costs);
  const decision = decideContinuity({
    proposedAction: target,
    currentAction: ctx.currentAction,
    currentAdequacy: adequacy,
    proposedQuality,
    safeBoundary,
    stayCost: costs.stayCost,
    switchCost,
    economics: ctx.economics,
    hysteresis: proposal.bypassHysteresis === "declared_round_trip"
      ? { callIndex, switchedAtCall: null, minimumDwellCalls: state.minimumDwellCalls, previousAction: null }
      : {
        callIndex,
        switchedAtCall: state.switchedAtCall,
        minimumDwellCalls: state.minimumDwellCalls,
        previousAction: state.previousAction,
      },
  });
  const dwellHeld = decision.decision === "keep" && decision.reason.startsWith("minimum dwell hold");
  const hold = holdState(state, callIndex, signals, dwellHeld);
  const coldPrefill = Object.freeze({ ...costs.coldPrefill, countedOnce: true as const });

  const quality = { proposedQuality, proposedQualitySource };
  if (decision.decision !== "switch" || decision.action === null) {
    return settle({
      record: record({
        ...base,
        ...quality,
        proposal: target,
        policyKind: proposal.kind,
        hold,
        coldPrefill,
        gate: decision,
        reason: `gate ${decision.decision}: ${decision.reason}`,
        applied: { kind: "none", reason: `gate ${decision.decision}: ${decision.reason}` },
      }),
      nextState: advanced,
    });
  }

  let applied: AppliedResult;
  try {
    const result = await ctx.apply(decision.action, ctx.currentAction, ctx.quiescence.issuingToolCallIds);
    applied = result.kind === "applied"
      ? { kind: "applied", action: decision.action }
      : { kind: "rejected", reason: result.reason };
  } catch (error) {
    applied = {
      kind: "failed",
      reason: `transactional application threw: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const nextState: BoundaryGateState = applied.kind === "applied"
    ? Object.freeze({
        callIndex,
        switchedAtCall: callIndex,
        previousAction: ctx.currentAction,
        minimumDwellCalls: state.minimumDwellCalls,
        switches: state.switches + 1,
      })
    : advanced;

  return settle({
    record: record({
      ...base,
      ...quality,
      proposal: target,
      policyKind: proposal.kind,
      hold,
      coldPrefill,
      gate: decision,
      reason: `gate switch: ${decision.reason}`,
      applied,
    }),
    nextState,
  });
}

/** Convenience predicate for callers that only need "did this boundary change the action". */
export function appliedAction(outcome: BoundaryOutcome): ExactAction | null {
  return outcome.record.applied.kind === "applied" ? outcome.record.applied.action : null;
}

/** Stable identity of a recorded applied action, for exact-match assertions in evidence. */
export function appliedActionKey(outcome: BoundaryOutcome): string | null {
  const action = appliedAction(outcome);
  return action === null ? null : exactActionKey(action);
}

/* ------------------------------------------------------------------ *
 * T19 switch policy → ContinuationPolicyLike
 * ------------------------------------------------------------------ */

export interface SwitchPolicyAdapterOptions {
  /**
   * Declared (uncalibrated) quality of the frozen cheap action for a
   * switch-down proposal. `null` = unknown: the gate then abstains on every
   * switch-down from an adequate action. Never inferred here.
   */
  readonly switchDownProposedQuality: QualityEstimate | null;
  readonly initialState?: SwitchPolicyState;
}

export interface SwitchPolicyAdapter extends ContinuationPolicyLike {
  /** Carried policy state after the last settled boundary. */
  state(): SwitchPolicyState;
  readonly paramsDigest: string;
}

/**
 * Adapt the pure T19 `decideContinuation` to the gate. The policy state is
 * committed only in `settle`, using what the boundary actually did, so a
 * gated-off, rejected or failed proposal never advances the policy's belief.
 * A boundary with no extracted signals is an abstention (no row to decide on).
 */
export function createSwitchPolicyAdapter(params: SwitchPolicyParams, options: SwitchPolicyAdapterOptions): SwitchPolicyAdapter {
  const paramsDigest = switchPolicyParamsDigest(params);
  let state = options.initialState ?? initialSwitchPolicyState(params);
  let pending: SwitchPolicyDecision | null = null;

  return {
    paramsDigest,
    state: () => state,
    decide(_gateState, signals) {
      // A decide without settle (e.g. the cost source threw) did not apply.
      if (pending !== null) state = reconcileSwitchPolicyState(state, pending, false);
      pending = null;
      if (signals === null) {
        return { kind: "abstain", reason: "no settled tool-turn signal row for this boundary" };
      }
      const decision = decideContinuation(state, signals, params);
      pending = decision;
      const detail = {
        switchPolicyId: decision.policyId,
        switchPolicyParamsDigest: decision.paramsDigest,
        arm: decision.arm,
        reasonCode: decision.reasonCode,
        policyHold: decision.hold,
        signalsUsed: decision.signalsUsed,
        proposalSource: decision.proposalSource,
        policyBeliefCurrent: decision.currentAction,
      };
      if (decision.kind !== "apply_proposal") {
        return { kind: decision.kind, reason: `${decision.reasonCode}: ${decision.reason}`, detail };
      }
      const withTrigger = { ...detail, direction: decision.direction, triggerEvidence: decision.triggerEvidence };
      if (decision.direction === "escalate") {
        return {
          kind: "apply_proposal",
          action: decision.action,
          reason: `${decision.reasonCode}: ${decision.reason}`,
          currentInadequateReason: `${decision.reasonCode} (frozen ${decision.triggerEvidence} trigger)`,
          proposedQuality: null,
          proposedQualitySource: "not required: policy declared the current action inadequate",
          detail: withTrigger,
        };
      }
      return {
        kind: "apply_proposal",
        action: decision.action,
        reason: `${decision.reasonCode}: ${decision.reason}`,
        proposedQuality: options.switchDownProposedQuality,
        proposedQualitySource: options.switchDownProposedQuality === null
          ? "unknown: params declare no switch-down quality"
          : "declared experiment parameter (uncalibrated)",
        ...(decision.roundTripReturn === true ? { bypassHysteresis: "declared_round_trip" as const } : {}),
        detail: withTrigger,
      };
    },
    settle(applied) {
      if (pending === null) return;
      state = reconcileSwitchPolicyState(state, pending, applied.kind === "applied");
      pending = null;
    },
  };
}

/**
 * The one hysteresis source. T19's `holdToolTurns` suppresses switch-down
 * through tool turn `t + hold` inclusive; the gate's dwell blocks while
 * `callIndex - switchedAtCall < minimumDwellCalls`. With one quiescent
 * boundary per settled tool turn these coincide exactly at `hold + 1`, so the
 * policy hold is authoritative and the gate dwell is derived from it, never
 * set independently. Escalation bypasses both (policy exemption; gate
 * capability path on declared inadequacy).
 */
export function gateDwellForPolicyHold(holdToolTurns: number): number {
  if (!Number.isInteger(holdToolTurns) || holdToolTurns < 0) throw new RangeError("holdToolTurns must be a non-negative integer");
  return holdToolTurns + 1;
}
