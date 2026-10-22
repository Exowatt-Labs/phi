/**
 * Router v6 EV candidate choice for an up step (params.v6.ev.fallThrough; absent or "off" = the effort-first verdict alone).
 *
 * With "next_model_up" (revision v2, 2026-10-11), when an UP step's proposed target is the same model's higher effort (the
 * effort-first step), the router evaluates that target AND every candidate ranked strictly above `from` in the ladder pool
 * that is a different model, and takes the candidate with the highest EV above margin (ties → the cheaper switch path:
 * remaining switch cost + cache rewrite, then rank order). None above margin → stay on the effort-first verdict (held).
 * v1 ran the candidates only when the effort-first EV was `ev_unknown`; once sol@high was priced its measured
 * `ev_below_margin` blocked every escalation even when a different model had positive EV. Down / return moves are out of
 * scope. Every evaluation goes into the returned record for the decision row. Pure; the caller supplies the evaluator.
 */

import type { ExactAction } from "../contracts/core.ts";
import { specOf, type EvFallThroughMode, type EvReason, type EvRecord } from "./ev-switching.ts";
import { poolRank } from "./pool.ts";
import type { ActionPool } from "./types.ts";

export const EV_FALL_THROUGH_REVISION = "ev-fallthrough/v2" as const;

export interface EvFallThroughStep {
  readonly role: "effort_first" | "fall_through";
  readonly from: string;
  readonly to: string;
  readonly ev: number | null;
  readonly reason: EvReason;
}

export interface EvFallThroughRecord {
  readonly revision: typeof EV_FALL_THROUGH_REVISION;
  readonly mode: "next_model_up";
  readonly evaluated: readonly EvFallThroughStep[];
  /** Spec of the taken candidate (the effort-first target or a different model), or null (stay: nothing above margin). */
  readonly chosen: string | null;
  readonly chosenRole: EvFallThroughStep["role"] | null;
  readonly reason: "best_above_margin" | "none_above_margin";
}

const sameModel = (a: ExactAction, b: ExactAction) => a.providerId === b.providerId && a.modelId === b.modelId;

/** Pool entries ranked strictly above `from` that are a different model, in rank order (pool order among ties). */
export function fallThroughCandidates(pool: ActionPool, from: ExactAction): ExactAction[] {
  const c = poolRank(pool, from);
  if (c === null) return [];
  return pool
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => e.rank !== null && e.rank > c && !sameModel(e.action, from))
    .sort((x, y) => x.e.rank! - y.e.rank! || x.i - y.i)
    .map(({ e }) => e.action);
}

/** Switch-path cost of a candidate for the tie-break (unknown → +∞, i.e. never preferred on a tie). */
const pathCost = (r: EvRecord): number => (r.switchRemainingUsd === null || r.cacheRewriteUsd === null ? Number.POSITIVE_INFINITY : r.switchRemainingUsd + r.cacheRewriteUsd);
const EV_TIE = 1e-9;

/**
 * record null = not applicable (switch off, not an up step, or the target is not the same model's higher effort); then the
 * caller keeps the effort-first verdict unchanged.
 */
export function evaluateFallThrough(
  mode: EvFallThroughMode | undefined, from: ExactAction, proposed: ExactAction, first: EvRecord, candidates: readonly ExactAction[],
  evaluate: (to: ExactAction) => EvRecord | null,
): { readonly chosen: { readonly to: ExactAction; readonly ev: EvRecord } | null; readonly record: EvFallThroughRecord | null } {
  if (mode !== "next_model_up" || first.direction !== "up" || !sameModel(from, proposed)) return { chosen: null, record: null };
  const step = (role: EvFallThroughStep["role"], r: EvRecord): EvFallThroughStep => ({ role, from: r.from, to: r.to, ev: r.ev, reason: r.reason });
  const evaluated: EvFallThroughStep[] = [step("effort_first", first)];
  const above: { to: ExactAction; ev: EvRecord; role: EvFallThroughStep["role"]; order: number }[] = [];
  if (first.reason === "ev_above_margin" && first.ev !== null) above.push({ to: proposed, ev: first, role: "effort_first", order: 0 });
  candidates.forEach((to, i) => {
    const r = evaluate(to);
    if (r === null) {
      evaluated.push({ role: "fall_through", from: specOf(from), to: specOf(to), ev: null, reason: "ev_unknown" });
      return;
    }
    evaluated.push(step("fall_through", r));
    if (r.reason === "ev_above_margin" && r.ev !== null) above.push({ to, ev: r, role: "fall_through", order: i + 1 });
  });
  above.sort((a, b) => (Math.abs(b.ev.ev! - a.ev.ev!) > EV_TIE ? b.ev.ev! - a.ev.ev! : pathCost(a.ev) - pathCost(b.ev) || a.order - b.order));
  const best = above[0] ?? null;
  const record: EvFallThroughRecord = Object.freeze({
    revision: EV_FALL_THROUGH_REVISION, mode: "next_model_up", evaluated: Object.freeze(evaluated), chosen: best === null ? null : specOf(best.to), chosenRole: best?.role ?? null,
    reason: best === null ? "none_above_margin" : "best_above_margin",
  });
  return { chosen: best === null ? null : { to: best.to, ev: best.ev }, record };
}
