/**
 * OWNER: wide action space (2026-10-09). Rank lookups over the params-declared ordered action pool (types.ts ActionPool).
 * Pure. Call sites: ladder.ts atOrAbove (upward-only escalation), prefinish one-tier steps, start-tier demand map.
 * Unknown stays unknown: an action outside the pool, or an entry with rank null, has no rank; equal ranks are ties.
 */

import { EFFORT_LEVELS, type ExactAction } from "../contracts/core.ts";
import { sameAction } from "../continuity/switch-policy.ts";
import { ESCALATION_MODEL_TIERS, type ActionPool, type PoolEntry } from "./types.ts";

/** Declared rank of an exact action in the pool; null when absent or unranked. */
export function poolRank(pool: ActionPool, action: ExactAction): number | null {
  return pool.find((e) => sameAction(e.action, action))?.rank ?? null;
}

export function poolEntry(pool: ActionPool, action: ExactAction): PoolEntry | null {
  return pool.find((e) => sameAction(e.action, action)) ?? null;
}

/**
 * Legacy order (no params.pool): ESCALATION_MODEL_TIERS model tier, then EFFORT_LEVELS. Unranked model on either side → true.
 * With a pool: ranks compare; unknown/unranked on either side → true (no rank, never switch: it could be a downgrade);
 * a tie (equal ranks) → true.
 */
export function rankAtOrAbove(current: ExactAction, target: ExactAction, pool?: ActionPool): boolean {
  if (sameAction(current, target)) return true;
  if (pool !== undefined) {
    const c = poolRank(pool, current);
    const t = poolRank(pool, target);
    if (c === null || t === null) return true;
    return c >= t;
  }
  const tier = (a: ExactAction) => (ESCALATION_MODEL_TIERS as readonly string[]).indexOf(a.modelId);
  const ct = tier(current);
  const tt = tier(target);
  if (ct < 0 || tt < 0) return true;
  if (ct !== tt) return ct > tt;
  return EFFORT_LEVELS.indexOf(current.effort) >= EFFORT_LEVELS.indexOf(target.effort);
}

/**
 * The unique next entry strictly above (`up`) or below (`down`) the current rank, nearest first. null when the current
 * action has no rank, nothing is strictly above/below, or the nearest rank is shared by several entries (tie → no choice).
 */
export function poolNeighbor(pool: ActionPool, current: ExactAction, direction: "up" | "down"): PoolEntry | null {
  const c = poolRank(pool, current);
  if (c === null) return null;
  const ranked = pool.filter((e): e is PoolEntry & { rank: number } => e.rank !== null && (direction === "up" ? e.rank > c : e.rank < c));
  if (ranked.length === 0) return null;
  const nearest = direction === "up" ? Math.min(...ranked.map((e) => e.rank)) : Math.max(...ranked.map((e) => e.rank));
  const at = ranked.filter((e) => e.rank === nearest);
  return at.length === 1 ? at[0]! : null;
}

/**
 * Router v6 effort-first up step (§v6.6; review H2): the same model's next higher effort in the pool, only when both are
 * ranked and it ranks strictly above the current entry (a declared tie or lower rank is not an up move). null otherwise.
 */
export function effortFirstUp(pool: ActionPool, current: ExactAction): ExactAction | null {
  const c = poolRank(pool, current);
  if (c === null) return null;
  const ci = EFFORT_LEVELS.indexOf(current.effort);
  const next = pool.filter((e) => e.action.providerId === current.providerId && e.action.modelId === current.modelId && EFFORT_LEVELS.indexOf(e.action.effort) > ci)
    .sort((x, y) => EFFORT_LEVELS.indexOf(x.action.effort) - EFFORT_LEVELS.indexOf(y.action.effort))[0];
  return next !== undefined && next.rank !== null && next.rank > c ? next.action : null;
}
