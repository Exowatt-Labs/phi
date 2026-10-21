/**
 * Router v7 `tierOfAction` (docs/spec/router-v7.md §v7.3): the declared tier of any action, for hint comparison and
 * author-tier tracking. Lookup over the digest-pinned table (v7.ts parseTierOfActionTable); pure except the loader.
 */

import { readFileSync } from "node:fs";

import { EFFORT_LEVELS, type EffortLevel } from "../contracts/core.ts";
import { parseTierOfActionTable, type TierOfActionTable } from "./v7.ts";
import { V7_TIERS, type V7Params, type V7Tier } from "./v7-types.ts";

export type TierOrUnknown = V7Tier | "unknown";
export interface ActionRef { readonly providerId: string | null; readonly modelId: string | null; readonly effort: EffortLevel | null }
export type TierBasis = "table" | "one_m_base" | "max_suffix" | "all_efforts" | "kimi" | "unknown";
export interface TierOfActionResult { readonly tier: TierOrUnknown; readonly basis: TierBasis; readonly key: string | null }

export const tierRank = (t: V7Tier): number => V7_TIERS.indexOf(t);
export const tierPlusOne = (t: V7Tier): V7Tier => V7_TIERS[Math.min(tierRank(t) + 1, V7_TIERS.length - 1)]!;
export const maxTier = (a: V7Tier, b: V7Tier): V7Tier => (tierRank(a) >= tierRank(b) ? a : b);
export const minTier = (a: V7Tier, b: V7Tier): V7Tier => (tierRank(a) <= tierRank(b) ? a : b);

/** The pinned tierOfAction file named by params.v7.tiers.tierOfAction (digest checked by the parser). */
export function loadTierOfAction(p: V7Params, repoRoot: URL = new URL("../../", import.meta.url)): TierOfActionTable {
  const raw = JSON.parse(readFileSync(new URL(p.tiers.tierOfAction.file, repoRoot), "utf8"));
  return parseTierOfActionTable(raw, p.tiers.tierOfAction.digest, p.effortCollapse, []);
}

function lookupLine(t: TierOfActionTable, provider: string, model: string, effort: EffortLevel | null): { tier: V7Tier; basis: TierBasis; key: string } | null {
  const prefix = `${provider}/${model}@`;
  const efforts = Object.keys(t.entries).filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length) as EffortLevel);
  if (efforts.length === 0) return null;
  if (effort === null) {
    const tiers = new Set(efforts.map((e) => t.entries[`${prefix}${e}`]!));
    return tiers.size === 1 ? { tier: [...tiers][0]!, basis: "all_efforts", key: `${provider}/${model}` } : null;
  }
  const exact = t.entries[`${prefix}${effort}`];
  if (exact !== undefined) return { tier: exact, basis: "table", key: `${prefix}${effort}` };
  if (effort === "max" || effort === "xhigh") {
    const top = efforts.sort((a, b) => EFFORT_LEVELS.indexOf(b) - EFFORT_LEVELS.indexOf(a))[0]!;
    return { tier: t.entries[`${prefix}${top}`]!, basis: "max_suffix", key: `${prefix}${top}` };
  }
  return null;
}

/**
 * Tier of an action: the table entry; a 1M variant as its base model; `:max`/`xhigh` as the model's highest listed effort;
 * no effort → the model's tier when every listed effort shares it; a kimi alias → cheap; anything else `unknown`.
 */
export function tierOfAction(t: TierOfActionTable, a: ActionRef): TierOfActionResult {
  if (a.providerId === null || a.modelId === null) return { tier: "unknown", basis: "unknown", key: null };
  const direct = lookupLine(t, a.providerId, a.modelId, a.effort);
  if (direct !== null) return direct;
  if (a.providerId.endsWith("-1m")) {
    const base = lookupLine(t, a.providerId.slice(0, -3), a.modelId, a.effort);
    if (base !== null) return { tier: base.tier, basis: "one_m_base", key: base.key };
  }
  if (/(^|[-.])kimi([-.]|$)/.test(a.modelId)) return { tier: "cheap", basis: "kimi", key: `${a.providerId}/${a.modelId}` };
  return { tier: "unknown", basis: "unknown", key: null };
}

/** The author-tier reading (§v7.8.5): an unmappable action resolves to balanced with `author_tier_assumed`. */
export function authorTierOf(t: TierOfActionTable, a: ActionRef): { readonly tier: V7Tier; readonly assumed: boolean; readonly basis: TierBasis } {
  const r = tierOfAction(t, a);
  return r.tier === "unknown" ? { tier: "balanced", assumed: true, basis: "unknown" } : { tier: r.tier, assumed: false, basis: r.basis };
}
