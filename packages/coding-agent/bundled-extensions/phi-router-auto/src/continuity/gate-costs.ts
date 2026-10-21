/**
 * Boundary cost source for the continuity gate, built from the T27 prefix
 * planner (`buildPrefixCostInput`) and the installed-registry nominal rate card
 * (`loadCatalogueRates`). Gross nominal estimate; not verified billing.
 *
 * The switch path's U (ordinary input) bucket carries the cold prefill of the
 * new prefix on its first call; the gate composes it as `uncachedPrefill`
 * exactly once (§18). Unknown context size, unpriced actions or undeclared
 * categories stay `null` (unknown), never 0, so the gate abstains.
 *
 * Contract authority: docs/spec/continuity-and-caching.md §18.
 */

import type { ExactAction } from "../contracts/core.ts";
import { buildPrefixCostInput, type CachePricing, type PrefixPathPlan } from "../optimization/continuity/cache.ts";
import type { CostAmount, TrajectoryCost } from "../optimization/continuity/gate.ts";
import { selectTau2Rate, type Tau2CatalogueRateCard } from "../eval/tau2/rate-card.ts";
import type { BoundaryCostInputs, BoundaryCostSource } from "./boundary-gate.ts";

export const PATH_INVARIANT_CATEGORIES = ["router", "userWork", "retries", "verification", "fallback", "handoff"] as const;
export type PathInvariantCategory = (typeof PATH_INVARIANT_CATEGORIES)[number];

/** Declared forecast parameters (experiment parameters, not measurements). */
export interface GateCostParams {
  /** Remaining model calls assumed for the forecast horizon. */
  readonly horizonCalls: number;
  readonly newInputTokensPerCall: number;
  readonly outputTokensPerCall: number;
  readonly explicitWriteOnSeed: boolean;
  /**
   * Categories declared identical on the stay and switch paths. They are
   * entered as 0 on both sides — a declared zero *difference*, not an imputed
   * cost; undeclared categories stay unknown and force abstention.
   */
  readonly pathInvariantCategories: readonly PathInvariantCategory[];
}

const UNKNOWN: CostAmount = Object.freeze({ usd: null, ms: null, usdUncertainty: 0, msUncertainty: 0 });
const DECLARED_EQUAL: CostAmount = Object.freeze({ usd: 0, ms: null, usdUncertainty: 0, msUncertainty: 0 });

export function validateGateCostParams(params: GateCostParams): readonly string[] {
  const problems: string[] = [];
  const posInt = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 1;
  const nonNeg = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
  if (!posInt(params.horizonCalls)) problems.push("cost.horizonCalls must be an integer >= 1");
  if (!nonNeg(params.newInputTokensPerCall)) problems.push("cost.newInputTokensPerCall must be >= 0");
  if (!nonNeg(params.outputTokensPerCall)) problems.push("cost.outputTokensPerCall must be >= 0");
  if (typeof params.explicitWriteOnSeed !== "boolean") problems.push("cost.explicitWriteOnSeed must be boolean");
  if (!Array.isArray(params.pathInvariantCategories)
      || params.pathInvariantCategories.some((c) => !(PATH_INVARIANT_CATEGORIES as readonly string[]).includes(c))) {
    problems.push(`cost.pathInvariantCategories must be a subset of ${PATH_INVARIANT_CATEGORIES.join(",")}`);
  }
  return problems;
}

function actionId(action: ExactAction): string {
  return `${action.providerId}/${action.modelId}`;
}

interface PathCost {
  readonly cost: TrajectoryCost;
  readonly note: string;
}

function pathCost(
  card: Tau2CatalogueRateCard,
  params: GateCostParams,
  action: ExactAction,
  path: "stay" | "switch",
  contextTokens: number | null,
): PathCost {
  const invariant = (category: PathInvariantCategory): CostAmount =>
    params.pathInvariantCategories.includes(category) ? DECLARED_EQUAL : UNKNOWN;
  const rest = {
    router: invariant("router"), userWork: invariant("userWork"), retries: invariant("retries"),
    verification: invariant("verification"), fallback: invariant("fallback"), handoff: invariant("handoff"),
  };
  const id = actionId(action);
  if (card.economics.rates[id] === undefined || contextTokens === null) {
    const why = contextTokens === null ? "context token count unknown" : `${id} not priced by rate card`;
    return {
      cost: { uncachedPrefill: UNKNOWN, cacheWrite: UNKNOWN, cacheRead: UNKNOWN, output: UNKNOWN, ...rest },
      note: `${path} ${id}: ${why}`,
    };
  }
  const rate = selectTau2Rate(card.economics, id, contextTokens);
  const pricing: CachePricing = {
    currency: card.economics.currency, perTokens: 1_000_000,
    uncached: rate.input, write: rate.cacheWrite, read: rate.cacheRead,
  };
  const plan: PrefixPathPlan = {
    path,
    calls: Array.from({ length: params.horizonCalls }, () => ({ prefixTokens: contextTokens, newInputTokens: params.newInputTokensPerCall })),
    explicitWriteOnSeed: params.explicitWriteOnSeed,
  };
  const prefix = buildPrefixCostInput(plan, pricing);
  const outputUsd = params.horizonCalls * params.outputTokensPerCall * rate.output / 1_000_000;
  return {
    cost: { ...prefix.cost, output: { usd: outputUsd, ms: null, usdUncertainty: 0, msUncertainty: 0 }, ...rest },
    note: `${path} ${id}: ${prefix.coldPrefills} cold prefill(s), ${params.horizonCalls} call horizon at ${contextTokens} context tokens`,
  };
}

/**
 * Cost source for `evaluateBoundary`. `contextTokens` returns the latest
 * observed context size (e.g. last assistant usage total), or null if unknown.
 * It is asked once per path with that path's action, so a caller can return the
 * size in that action's token units (params.v6.ev.tokenRatio); a getter that
 * ignores the argument prices both paths on the same count.
 */
export function createRateCardCostSource(
  card: Tau2CatalogueRateCard,
  params: GateCostParams,
  contextTokens: (action?: ExactAction) => number | null,
): BoundaryCostSource {
  const problems = validateGateCostParams(params);
  if (problems.length > 0) throw new TypeError(`invalid gate cost params: ${problems.join("; ")}`);
  return (proposal, current): BoundaryCostInputs => {
    const stay = pathCost(card, params, current, "stay", contextTokens(current));
    const switching = pathCost(card, params, proposal, "switch", contextTokens(proposal));
    const { uncachedPrefill, ...switchCostExcludingColdPrefill } = switching.cost;
    return {
      stayCost: stay.cost,
      switchCostExcludingColdPrefill,
      coldPrefill: {
        kind: "cold",
        usd: uncachedPrefill.usd,
        ms: uncachedPrefill.ms,
        usdUncertainty: uncachedPrefill.usdUncertainty,
        msUncertainty: uncachedPrefill.msUncertainty,
        source: `buildPrefixCostInput U bucket (gross-nominal); rate card ${card.source.digest}; ${switching.note}; ${stay.note}`,
      },
    };
  };
}

/** A cost source that reports every amount unknown (the gate then abstains). */
export function unknownCostSource(reason: string): BoundaryCostSource {
  const all: TrajectoryCost = {
    uncachedPrefill: UNKNOWN, cacheWrite: UNKNOWN, cacheRead: UNKNOWN, output: UNKNOWN, router: UNKNOWN,
    userWork: UNKNOWN, retries: UNKNOWN, verification: UNKNOWN, fallback: UNKNOWN, handoff: UNKNOWN,
  };
  const { uncachedPrefill: _u, ...rest } = all;
  return () => ({
    stayCost: all,
    switchCostExcludingColdPrefill: rest,
    coldPrefill: { kind: "cold", usd: null, ms: null, usdUncertainty: 0, msUncertainty: 0, source: `unknown: ${reason}` },
  });
}
