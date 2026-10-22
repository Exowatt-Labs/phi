/**
 * RANDOM-MIX-V1: share-matched random-allocation control (arXiv:2608.14641
 * argues router comparisons need one; docs/research/2026-10-06-random-mix-control.md).
 *
 * Every agent call after the first independently goes to the policy's cheap
 * action with probability `pCheap`, else to its frontier action. The first
 * call (index 0) is always the frontier, like COMBO-V2. The coin is a pure
 * function of (seed, coinKey, callIndex), so a cell's allocation is
 * reproducible from its queue cell key alone and independent of the
 * transcript. Pure: no I/O.
 */

import { createHash } from "node:crypto";

import { EFFORT_LEVELS, type ExactAction } from "../contracts/core.ts";

export const RANDOM_MIX_REVISION = "continuity-random-mix/v1" as const;
/** u = first 52 bits of sha256("random-mix/v1|seed|coinKey|callIndex") / 2^52. */
export const RANDOM_MIX_COIN = "sha256-u52-v1" as const;
/** Phi flag carrying the per-cell coin key (the queue cell key, e.g. `retail-1__rmix__rep2`). */
export const RANDOM_MIX_COIN_KEY_FLAG = "router-continuity-coin-key";

export interface RandomMixParams {
  readonly revision: typeof RANDOM_MIX_REVISION;
  readonly enabled: boolean;
  /** Probability that a non-first call goes to `policy.cheapAction`. */
  readonly pCheap: number;
  readonly seed: number;
  readonly coin: typeof RANDOM_MIX_COIN;
  readonly firstCall: "frontier";
  /**
   * Optional declared action set (weights sum to 1, listed order = cumulative coin order). Absent = the
   * cheap/frontier pair, and then the member is omitted so every earlier params digest is unchanged.
   * Present: `pCheap` must equal the total weight off `policy.frontierAction` (reporting share).
   */
  readonly mix?: readonly RandomMixEntry[];
}

export interface RandomMixEntry {
  readonly action: ExactAction;
  readonly weight: number;
}

const WEIGHT_EPS = 1e-9;

function parseMix(value: unknown): readonly RandomMixEntry[] {
  if (!Array.isArray(value) || value.length === 0) throw new TypeError("params.randomMix.mix must be a non-empty array");
  const seen = new Set<string>();
  const entries = value.map((raw, i): RandomMixEntry => {
    const path = `params.randomMix.mix[${i}]`;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new TypeError(`${path} must be an object`);
    const r = raw as Record<string, unknown>;
    for (const k of Object.keys(r)) if (k !== "action" && k !== "weight") throw new TypeError(`${path}.${k} is not a known field`);
    const a = r.action as Record<string, unknown> | null;
    if (typeof a !== "object" || a === null) throw new TypeError(`${path}.action must be an object`);
    for (const f of ["providerId", "modelId", "effort"]) {
      if (typeof a[f] !== "string" || (a[f] as string) === "") throw new TypeError(`${path}.action.${f} must be a non-empty string`);
    }
    if (!(EFFORT_LEVELS as readonly string[]).includes(a.effort as string)) throw new TypeError(`${path}.action.effort must be one of ${EFFORT_LEVELS.join("|")}`);
    if (typeof r.weight !== "number" || !Number.isFinite(r.weight) || r.weight <= 0 || r.weight > 1) throw new TypeError(`${path}.weight must be a number in (0, 1]`);
    const action = Object.freeze({ providerId: a.providerId as string, modelId: a.modelId as string, effort: a.effort as ExactAction["effort"] });
    const key = `${action.providerId}/${action.modelId}@${action.effort}`;
    if (seen.has(key)) throw new TypeError(`params.randomMix.mix has a duplicate action ${key}`);
    seen.add(key);
    return Object.freeze({ action, weight: r.weight });
  });
  const total = entries.reduce((sum, e) => sum + e.weight, 0);
  if (Math.abs(total - 1) > WEIGHT_EPS) throw new TypeError(`params.randomMix.mix weights must sum to 1, got ${total}`);
  return Object.freeze(entries);
}

/** Off-frontier share of a declared mix; must equal `pCheap` (checked where the frontier is known). */
export function randomMixOffFrontierShare(mix: readonly RandomMixEntry[], frontier: ExactAction): number {
  return mix.reduce((sum, e) => sum + (sameExact(e.action, frontier) ? 0 : e.weight), 0);
}

const sameExact = (a: ExactAction, b: ExactAction): boolean => a.providerId === b.providerId && a.modelId === b.modelId && a.effort === b.effort;

export function parseRandomMixParams(value: unknown): RandomMixParams {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("params.randomMix must be an object");
  const v = value as Record<string, unknown>;
  for (const k of Object.keys(v)) {
    if (!["revision", "enabled", "pCheap", "seed", "coin", "firstCall", "mix"].includes(k)) throw new TypeError(`params.randomMix.${k} is not a known field`);
  }
  if (v.revision !== RANDOM_MIX_REVISION) throw new TypeError(`params.randomMix.revision must be ${RANDOM_MIX_REVISION}`);
  if (typeof v.enabled !== "boolean") throw new TypeError("params.randomMix.enabled must be a boolean");
  if (typeof v.pCheap !== "number" || !Number.isFinite(v.pCheap) || v.pCheap < 0 || v.pCheap > 1) {
    throw new TypeError("params.randomMix.pCheap must be a number in [0, 1]");
  }
  if (typeof v.seed !== "number" || !Number.isSafeInteger(v.seed) || v.seed < 0) throw new TypeError("params.randomMix.seed must be a non-negative safe integer");
  if (v.coin !== RANDOM_MIX_COIN) throw new TypeError(`params.randomMix.coin must be ${RANDOM_MIX_COIN}`);
  if (v.firstCall !== "frontier") throw new TypeError("params.randomMix.firstCall must be 'frontier'");
  const mix = v.mix === undefined ? undefined : parseMix(v.mix);
  return Object.freeze({ revision: RANDOM_MIX_REVISION, enabled: v.enabled, pCheap: v.pCheap, seed: v.seed, coin: RANDOM_MIX_COIN, firstCall: "frontier" as const,
    ...(mix === undefined ? {} : { mix }) });
}

/** Uniform draw in [0, 1) for one (seed, coinKey, callIndex). */
export function randomMixU(seed: number, coinKey: string, callIndex: number): number {
  if (coinKey === "") throw new TypeError("random-mix coin key must be non-empty");
  if (!Number.isSafeInteger(callIndex) || callIndex < 0) throw new TypeError("random-mix callIndex must be a non-negative integer");
  const hex = createHash("sha256").update(`random-mix/v1|${seed}|${coinKey}|${callIndex}`, "utf8").digest("hex");
  return parseInt(hex.slice(0, 13), 16) / 2 ** 52;
}

export interface RandomMixDecision {
  readonly callIndex: number;
  readonly coinKey: string;
  /** null for the first call (no coin is drawn). */
  readonly u: number | null;
  readonly pCheap: number;
  readonly side: "cheap" | "frontier";
  readonly reason: "first_call_frontier" | "coin";
  readonly proposed: ExactAction;
  /** Index into `params.mix` for a declared-set coin; absent for the pair form and the first call. */
  readonly mixIndex?: number;
}

export function decideRandomMix(input: {
  readonly params: RandomMixParams;
  readonly frontier: ExactAction;
  readonly cheap: ExactAction;
  readonly coinKey: string;
  readonly callIndex: number;
}): RandomMixDecision {
  const { params, frontier, cheap, coinKey, callIndex } = input;
  if (callIndex === 0) {
    return { callIndex, coinKey, u: null, pCheap: params.pCheap, side: "frontier", reason: "first_call_frontier", proposed: frontier };
  }
  const u = randomMixU(params.seed, coinKey, callIndex);
  if (params.mix !== undefined) {
    let acc = 0;
    let mixIndex = params.mix.length - 1; // float tail guard: weights sum to 1 within WEIGHT_EPS
    for (let i = 0; i < params.mix.length; i += 1) {
      acc += params.mix[i]!.weight;
      if (u < acc) { mixIndex = i; break; }
    }
    const proposed = params.mix[mixIndex]!.action;
    return { callIndex, coinKey, u, pCheap: params.pCheap, side: sameExact(proposed, frontier) ? "frontier" : "cheap", reason: "coin", proposed, mixIndex };
  }
  const side = u < params.pCheap ? "cheap" : "frontier";
  return { callIndex, coinKey, u, pCheap: params.pCheap, side, reason: "coin", proposed: side === "cheap" ? cheap : frontier };
}
