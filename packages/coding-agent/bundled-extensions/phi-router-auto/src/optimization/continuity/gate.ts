import type { ExactAction } from "../../contracts/core.ts";
import { exactActionKey } from "../types.ts";

export const CONTINUITY_GATE_REVISION = "quality-first-continuity/v1" as const;

/** A forecasted amount. Currency and time deliberately remain separate. */
export interface CostAmount {
  readonly usd: number | null;
  readonly ms: number | null;
  readonly usdUncertainty: number;
  readonly msUncertainty: number;
}

/**
 * Complete remaining-trajectory categories. Fixed fields prevent router, user,
 * fallback, or handoff work from disappearing or being appended twice.
 */
export interface TrajectoryCost {
  readonly uncachedPrefill: CostAmount;
  readonly cacheWrite: CostAmount;
  readonly cacheRead: CostAmount;
  readonly output: CostAmount;
  readonly router: CostAmount;
  readonly userWork: CostAmount;
  readonly retries: CostAmount;
  readonly verification: CostAmount;
  readonly fallback: CostAmount;
  readonly handoff: CostAmount;
}

export type TrajectoryCostCategory = keyof TrajectoryCost;

/**
 * The prefix-priced subset of a path's remaining-trajectory cost: disjoint U/W/R
 * only. There is deliberately no "lost cache" / switch-penalty category — the
 * cold prefill a switch pays is already inside `uncachedPrefill` (charged once,
 * on the first call after the switch) and previously paid prefill is sunk cost,
 * so a second penalty would double-charge the same work (§18.4, §19.1).
 */
export type TrajectoryPrefixCost = Pick<TrajectoryCost, "uncachedPrefill" | "cacheWrite" | "cacheRead">;

export const TRAJECTORY_PREFIX_CATEGORIES: readonly (keyof TrajectoryPrefixCost)[] = [
  "uncachedPrefill", "cacheWrite", "cacheRead",
];

export interface TotalTrajectoryCost {
  readonly usd: number | null;
  readonly ms: number | null;
  readonly usdUncertainty: number;
  readonly msUncertainty: number;
  readonly unknownUsd: readonly TrajectoryCostCategory[];
  readonly unknownMs: readonly TrajectoryCostCategory[];
}

const COST_CATEGORIES: readonly TrajectoryCostCategory[] = [
  "uncachedPrefill", "cacheWrite", "cacheRead", "output", "router",
  "userWork", "retries", "verification", "fallback", "handoff",
];

function assertAmount(category: string, amount: CostAmount): void {
  for (const [name, value] of Object.entries(amount)) {
    if (value !== null && (!Number.isFinite(value) || value < 0)) {
      throw new RangeError(`${category}.${name} must be null or a non-negative finite number`);
    }
  }
}

export function totalTrajectoryCost(cost: TrajectoryCost): TotalTrajectoryCost {
  const unknownUsd: TrajectoryCostCategory[] = [];
  const unknownMs: TrajectoryCostCategory[] = [];
  let usd = 0;
  let ms = 0;
  let usdUncertainty = 0;
  let msUncertainty = 0;
  for (const category of COST_CATEGORIES) {
    const amount = cost[category];
    assertAmount(category, amount);
    if (amount.usd === null) unknownUsd.push(category);
    else usd += amount.usd;
    if (amount.ms === null) unknownMs.push(category);
    else ms += amount.ms;
    usdUncertainty += amount.usdUncertainty;
    msUncertainty += amount.msUncertainty;
  }
  return {
    usd: unknownUsd.length === 0 ? usd : null,
    ms: unknownMs.length === 0 ? ms : null,
    usdUncertainty,
    msUncertainty,
    unknownUsd,
    unknownMs,
  };
}

export interface QualityEstimate {
  readonly mean: number;
  readonly uncertainty: number;
}

export type CurrentAdequacy =
  | { readonly state: "adequate"; readonly reason: string; readonly quality: QualityEstimate }
  | { readonly state: "inadequate"; readonly reason: string }
  | { readonly state: "unknown"; readonly reason: string };

export type SafeBoundary =
  | { readonly state: "safe"; readonly boundary: "request" | "completed_tool" | "verified_protocol"; readonly receipt: string }
  | { readonly state: "unsafe"; readonly reason: string }
  | { readonly state: "unknown"; readonly reason: string };

export interface HysteresisInput {
  readonly callIndex: number;
  readonly switchedAtCall: number | null;
  readonly minimumDwellCalls: number;
  readonly previousAction: ExactAction | null;
}

export interface ContinuityEconomics {
  readonly criterion: "usd" | "ms" | "both";
  readonly minimumUsdBenefit: number;
  readonly minimumMsBenefit: number;
  readonly reversalUsdMargin: number;
  readonly reversalMsMargin: number;
}

export interface ContinuityInput {
  /** The gate can only accept this exact semantic proposal; it never chooses another. */
  readonly proposedAction: ExactAction;
  readonly currentAction: ExactAction;
  readonly currentAdequacy: CurrentAdequacy;
  readonly proposedQuality: QualityEstimate | null;
  readonly safeBoundary: SafeBoundary;
  readonly stayCost: TrajectoryCost;
  readonly switchCost: TrajectoryCost;
  readonly economics: ContinuityEconomics;
  readonly hysteresis: HysteresisInput;
}

export interface BenefitEstimate {
  readonly usd: number | null;
  readonly ms: number | null;
  readonly conservativeUsd: number | null;
  readonly conservativeMs: number | null;
}

export interface ContinuityDecision {
  readonly decision: "keep" | "switch" | "abstain";
  readonly action: ExactAction | null;
  readonly reason: string;
  readonly proposal: ExactAction;
  readonly current: ExactAction;
  readonly safeBoundary: SafeBoundary;
  readonly benefit: BenefitEstimate | null;
}

function qualityValid(quality: QualityEstimate): boolean {
  return Number.isFinite(quality.mean) && Number.isFinite(quality.uncertainty)
    && quality.uncertainty >= 0;
}

function safeToSwitch(input: ContinuityInput): ContinuityDecision | null {
  if (input.safeBoundary.state !== "safe") {
    return {
      decision: "abstain",
      action: null,
      reason: `switch boundary ${input.safeBoundary.state}: ${input.safeBoundary.reason}`,
      proposal: input.proposedAction,
      current: input.currentAction,
      safeBoundary: input.safeBoundary,
      benefit: null,
    };
  }
  return null;
}

function benefit(stay: TotalTrajectoryCost, switching: TotalTrajectoryCost): BenefitEstimate {
  return {
    usd: stay.usd === null || switching.usd === null ? null : stay.usd - switching.usd,
    ms: stay.ms === null || switching.ms === null ? null : stay.ms - switching.ms,
    conservativeUsd: stay.usd === null || switching.usd === null
      ? null : stay.usd - switching.usd - stay.usdUncertainty - switching.usdUncertainty,
    conservativeMs: stay.ms === null || switching.ms === null
      ? null : stay.ms - switching.ms - stay.msUncertainty - switching.msUncertainty,
  };
}

function thresholdMet(value: number | null, threshold: number): boolean | null {
  return value === null ? null : value >= threshold;
}

export function decideContinuity(input: ContinuityInput): ContinuityDecision {
  const boundedNumbers = [
    input.hysteresis.callIndex,
    input.hysteresis.minimumDwellCalls,
    input.economics.minimumUsdBenefit,
    input.economics.minimumMsBenefit,
    input.economics.reversalUsdMargin,
    input.economics.reversalMsMargin,
  ];
  if (boundedNumbers.some((value) => !Number.isFinite(value) || value < 0)) {
    throw new RangeError("continuity indices and economic margins must be non-negative and finite");
  }
  if (input.hysteresis.switchedAtCall !== null
      && (!Number.isFinite(input.hysteresis.switchedAtCall) || input.hysteresis.switchedAtCall < 0)) {
    throw new RangeError("switchedAtCall must be null or non-negative and finite");
  }
  const proposalKey = exactActionKey(input.proposedAction);
  if (proposalKey === exactActionKey(input.currentAction)) {
    if (input.currentAdequacy.state !== "adequate") {
      return { decision: "abstain", action: null, reason: `proposal equals a current action whose adequacy is ${input.currentAdequacy.state}`, proposal: input.proposedAction, current: input.currentAction, safeBoundary: input.safeBoundary, benefit: null };
    }
    return { decision: "keep", action: input.currentAction, reason: "proposal equals current adequate exact action", proposal: input.proposedAction, current: input.currentAction, safeBoundary: input.safeBoundary, benefit: null };
  }

  const boundaryBlock = safeToSwitch(input);
  if (boundaryBlock !== null) return boundaryBlock;

  if (input.currentAdequacy.state === "unknown") {
    return { decision: "abstain", action: null, reason: `current adequacy unknown: ${input.currentAdequacy.reason}`, proposal: input.proposedAction, current: input.currentAction, safeBoundary: input.safeBoundary, benefit: null };
  }
  if (input.currentAdequacy.state === "inadequate") {
    return { decision: "switch", action: input.proposedAction, reason: `current action inadequate: ${input.currentAdequacy.reason}; cache economics cannot veto`, proposal: input.proposedAction, current: input.currentAction, safeBoundary: input.safeBoundary, benefit: null };
  }

  if (input.hysteresis.switchedAtCall !== null
      && input.hysteresis.callIndex - input.hysteresis.switchedAtCall < input.hysteresis.minimumDwellCalls) {
    return { decision: "keep", action: input.currentAction, reason: "minimum dwell hold for adequate current action", proposal: input.proposedAction, current: input.currentAction, safeBoundary: input.safeBoundary, benefit: null };
  }

  if (input.proposedQuality === null || !qualityValid(input.proposedQuality) || !qualityValid(input.currentAdequacy.quality)) {
    return { decision: "abstain", action: null, reason: "quality or quality uncertainty unknown/invalid", proposal: input.proposedAction, current: input.currentAction, safeBoundary: input.safeBoundary, benefit: null };
  }
  const conservativeQualityDelta = input.proposedQuality.mean - input.currentAdequacy.quality.mean
    - input.proposedQuality.uncertainty - input.currentAdequacy.quality.uncertainty;
  if (conservativeQualityDelta < 0) {
    return { decision: "keep", action: input.currentAction, reason: "proposed quality does not preserve current quality after uncertainty", proposal: input.proposedAction, current: input.currentAction, safeBoundary: input.safeBoundary, benefit: null };
  }

  const estimate = benefit(totalTrajectoryCost(input.stayCost), totalTrajectoryCost(input.switchCost));
  const reversal = input.hysteresis.previousAction !== null
    && exactActionKey(input.hysteresis.previousAction) === proposalKey;
  const usdThreshold = input.economics.minimumUsdBenefit + (reversal ? input.economics.reversalUsdMargin : 0);
  const msThreshold = input.economics.minimumMsBenefit + (reversal ? input.economics.reversalMsMargin : 0);
  const usdMet = thresholdMet(estimate.conservativeUsd, usdThreshold);
  const msMet = thresholdMet(estimate.conservativeMs, msThreshold);

  const requiredUnknown = input.economics.criterion === "usd" ? usdMet === null
    : input.economics.criterion === "ms" ? msMet === null
    : usdMet === null || msMet === null;
  if (requiredUnknown) {
    return { decision: "abstain", action: null, reason: "switch benefit unknown in required economic unit", proposal: input.proposedAction, current: input.currentAction, safeBoundary: input.safeBoundary, benefit: estimate };
  }
  const passes = input.economics.criterion === "usd" ? usdMet === true
    : input.economics.criterion === "ms" ? msMet === true
    : usdMet === true && msMet === true;
  if (!passes) {
    return {
      decision: "keep",
      action: input.currentAction,
      reason: reversal ? "switch benefit does not clear reversal hysteresis margin" : "switch benefit does not clear uncertainty margin",
      proposal: input.proposedAction,
      current: input.currentAction,
      safeBoundary: input.safeBoundary,
      benefit: estimate,
    };
  }
  return { decision: "switch", action: input.proposedAction, reason: "quality preserved and switch benefit clears uncertainty/hysteresis margin", proposal: input.proposedAction, current: input.currentAction, safeBoundary: input.safeBoundary, benefit: estimate };
}
