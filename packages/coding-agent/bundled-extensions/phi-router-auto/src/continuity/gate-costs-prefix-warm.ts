/**
 * Opt-in warm-prefix pricing for the continuity gate's switch path.
 *
 * `createRateCardCostSource` (gate-costs.ts) books a full cold prefill of the
 * whole context on every switch. Retained real-Phi batch cells show otherwise
 * (docs/research/2026-10-06-reentry-cache-measurement.md):
 *   - switch-down first calls read the ~6.4k static system+tools prefix warm
 *     (509/513) and write only the conversation delta;
 *   - frontier re-entry within the 5-min TTL reads exactly the prefix the
 *     model had cached before the switch (14/14) and writes only the delta.
 *
 * With `prefixWarm` declared, the switch path's first call is priced as
 * warm-prefix cache read + delta cache write; per-call new input stays in the
 * U bucket (now `kind: "warm_reuse"`), so the declared warm state applies to
 * the prefix only (T62). Absent `prefixWarm`, or when no warm prefix applies
 * (assume_cold and no in-TTL re-entry), the source delegates to
 * `createRateCardCostSource` unchanged — the default is byte-identical.
 *
 * Declared experiment parameter, not a measurement: a lone production session
 * without concurrent cells would not see the cross-cell static-prefix hit.
 *
 * Contract authority: docs/spec/continuity-and-caching.md §18.
 */

import type { ExactAction } from "../contracts/core.ts";
import type { CostAmount } from "../optimization/continuity/gate.ts";
import { selectTau2Rate, type Tau2CatalogueRateCard } from "../eval/tau2/rate-card.ts";
import type { BoundaryCostInputs, BoundaryCostSource } from "./boundary-gate.ts";
import { createRateCardCostSource, validateGateCostParams, type GateCostParams } from "./gate-costs.ts";

export const PREFIX_WARM_REVISION = "continuity-prefix-warm/v1" as const;

export interface PrefixWarmParams {
  /** `observed`: the static system+tools prefix is read warm on a switch; `assume_cold`: it is not. */
  readonly sharedSystemTools: "observed" | "assume_cold";
  /** Declared static prefix size in tokens (measured 6,390 fable / 6,458 sonnet). */
  readonly sharedPrefixTokens: number;
  /** Re-entry to a model last served within this many ms reads its own earlier prefix warm; null = never. */
  readonly reentryWarmWithinMs: number | null;
}

/** What the target model had cached before the switch, if it was served earlier in this session. */
export interface PriorServing {
  readonly lastCallEndedAtMs: number;
  /** Prompt size (input + cacheRead + cacheWrite) of that model's last call: the prefix it cached. */
  readonly cachedPrefixTokens: number;
}

export type PriorServingLookup = (action: ExactAction) => PriorServing | null;

export interface PrefixSplit {
  readonly basis: "cold" | "shared_prefix" | "reentry";
  readonly warmReadTokens: number;
  readonly deltaWriteTokens: number;
}

export function validatePrefixWarmParams(p: PrefixWarmParams): readonly string[] {
  const problems: string[] = [];
  if (p.sharedSystemTools !== "observed" && p.sharedSystemTools !== "assume_cold") {
    problems.push("cost.prefixWarm.sharedSystemTools must be 'observed' or 'assume_cold'");
  }
  if (typeof p.sharedPrefixTokens !== "number" || !Number.isInteger(p.sharedPrefixTokens) || p.sharedPrefixTokens < 0) {
    problems.push("cost.prefixWarm.sharedPrefixTokens must be an integer >= 0");
  }
  if (p.reentryWarmWithinMs !== null
      && (typeof p.reentryWarmWithinMs !== "number" || !Number.isFinite(p.reentryWarmWithinMs) || p.reentryWarmWithinMs < 0)) {
    problems.push("cost.prefixWarm.reentryWarmWithinMs must be null or a finite number >= 0");
  }
  return problems;
}

/** Parses the optional params JSON block `cost.prefixWarm`; undefined stays undefined (default pricing). */
export function parsePrefixWarm(raw: unknown): PrefixWarmParams | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new TypeError("params.gate.cost.prefixWarm must be an object");
  const o = raw as Record<string, unknown>;
  const allowed = new Set(["sharedSystemTools", "sharedPrefixTokens", "reentryWarmWithinMs"]);
  for (const key of Object.keys(o)) if (!allowed.has(key)) throw new TypeError(`params.gate.cost.prefixWarm.${key} is not a known field`);
  const parsed = Object.freeze({
    sharedSystemTools: o["sharedSystemTools"] as PrefixWarmParams["sharedSystemTools"],
    sharedPrefixTokens: o["sharedPrefixTokens"] as number,
    reentryWarmWithinMs: (o["reentryWarmWithinMs"] ?? null) as number | null,
  });
  const problems = validatePrefixWarmParams(parsed);
  if (problems.length > 0) throw new TypeError(`invalid params.gate.cost.prefixWarm: ${problems.join("; ")}`);
  return parsed;
}

/**
 * How much of the switch target's first-call prefix is read warm. Re-entry
 * within the TTL reads the target's own earlier prefix; otherwise a declared
 * observed static prefix is read. The larger applicable warm prefix wins.
 * Gap exactly equal to the TTL counts as warm; beyond it, re-entry is cold.
 */
export function switchPrefixSplit(
  contextTokens: number,
  p: PrefixWarmParams,
  prior: PriorServing | null,
  nowMs: number,
): PrefixSplit {
  let basis: PrefixSplit["basis"] = "cold";
  let warm = 0;
  if (p.sharedSystemTools === "observed") {
    basis = "shared_prefix";
    warm = Math.min(p.sharedPrefixTokens, contextTokens);
  }
  if (prior !== null && p.reentryWarmWithinMs !== null) {
    const gap = nowMs - prior.lastCallEndedAtMs;
    if (gap >= 0 && gap <= p.reentryWarmWithinMs) {
      const own = Math.min(prior.cachedPrefixTokens, contextTokens);
      if (own >= warm) { basis = "reentry"; warm = own; }
    }
  }
  if (warm === 0) basis = "cold";
  return { basis, warmReadTokens: warm, deltaWriteTokens: contextTokens - warm };
}

function usd(tokens: number, price: number | null): number | null {
  return price === null ? null : tokens * price / 1_000_000;
}

function amount(value: number | null): CostAmount {
  return { usd: value, ms: null, usdUncertainty: 0, msUncertainty: 0 };
}

/**
 * Cost source with opt-in warm-prefix pricing. `prefixWarm` undefined returns
 * the default `createRateCardCostSource` itself. `priorServing`/`nowMs` feed
 * the re-entry rule; without them only the shared-prefix rule can apply.
 */
export function createPrefixWarmCostSource(
  card: Tau2CatalogueRateCard,
  params: GateCostParams,
  prefixWarm: PrefixWarmParams | undefined,
  contextTokens: () => number | null,
  priorServing: PriorServingLookup = () => null,
  nowMs: () => number = () => Date.now(),
): BoundaryCostSource {
  const base = createRateCardCostSource(card, params, contextTokens);
  if (prefixWarm === undefined) return base;
  const problems = [...validateGateCostParams(params), ...validatePrefixWarmParams(prefixWarm)];
  if (problems.length > 0) throw new TypeError(`invalid gate cost params: ${problems.join("; ")}`);
  return (proposal, current, signals): BoundaryCostInputs => {
    const c = base(proposal, current, signals);
    const tokens = contextTokens();
    const id = `${proposal.providerId}/${proposal.modelId}`;
    if (tokens === null || card.economics.rates[id] === undefined) return c;
    const split = switchPrefixSplit(tokens, prefixWarm, priorServing(proposal), nowMs());
    if (split.basis === "cold") return c;
    const rate = selectTau2Rate(card.economics, id, tokens);
    const h = params.horizonCalls;
    // First call: warm prefix read + delta written + its new input; later calls read the seeded prefix (as default).
    const newInputUsd = usd(h * params.newInputTokensPerCall, rate.input);
    const writeUsd = usd(split.deltaWriteTokens, rate.cacheWrite);
    const readUsd = usd(split.warmReadTokens + (h - 1) * tokens, rate.cacheRead);
    return {
      stayCost: c.stayCost,
      switchCostExcludingColdPrefill: { ...c.switchCostExcludingColdPrefill, cacheWrite: amount(writeUsd), cacheRead: amount(readUsd) },
      coldPrefill: {
        kind: "warm_reuse",
        usd: newInputUsd,
        ms: null,
        usdUncertainty: 0,
        msUncertainty: 0,
        source: `${PREFIX_WARM_REVISION} ${split.basis}: read ${split.warmReadTokens} warm, write ${split.deltaWriteTokens} delta, U = per-call new input only; declared, not measured per boundary; ${c.coldPrefill.source}`,
      },
    };
  };
}

/**
 * Live per-model record of the last completed call for the re-entry rule.
 * Keyed by `provider/model` (the provider prompt cache is per model, not per
 * effort). Prompt size = input + cacheRead + cacheWrite of that call's usage;
 * incomplete usage forgets the model, so re-entry is never claimed warm on an
 * unknown prefix.
 */
export class PriorServingRecorder {
  readonly #byModel = new Map<string, PriorServing>();

  observe(action: ExactAction | undefined, usage: unknown, endedAtMs: number): void {
    if (action === undefined) return;
    const key = `${action.providerId}/${action.modelId}`;
    const u = usage as Record<string, unknown> | undefined;
    const parts = [u?.["input"], u?.["cacheRead"], u?.["cacheWrite"]];
    if (!parts.every((v) => typeof v === "number" && Number.isFinite(v) && v >= 0)) {
      this.#byModel.delete(key);
      return;
    }
    const cachedPrefixTokens = (parts as number[]).reduce((a, b) => a + b, 0);
    this.#byModel.set(key, Object.freeze({ lastCallEndedAtMs: endedAtMs, cachedPrefixTokens }));
  }

  readonly lookup: PriorServingLookup = (action) => this.#byModel.get(`${action.providerId}/${action.modelId}`) ?? null;
}
