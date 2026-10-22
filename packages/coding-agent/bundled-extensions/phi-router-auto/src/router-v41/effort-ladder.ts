/**
 * Router v7 effort ladders (docs/spec/router-v7.md §v7.5.3, amendment 2026-10-15): within a tier, the exact action is a
 * rung of the tier's ladder chosen by a declared table — main-thread stage (+ the Q-TIER lean above the tier) or the
 * sub-agent role — never by a Jev "how much effort" question. Pure: the turn engine and the sub-agent policy call it;
 * `params.v7.effort.effortRouting` decides whether the result is applied (`apply`) or only logged (`log`).
 */

import { EFFORT_LEVELS } from "../contracts/core.ts";
import { parseActionSpec } from "../catalogue/selectable.ts";
import {
  V7_EFFORT_REVISION, V7_TIERS, type V7EffortLadder, type V7EffortMainStage, type V7EffortParams, type V7EffortSelector, type V7EffortSubagentRole, type V7Tier,
} from "./v7-types.ts";

export const EFFORT_LADDER_REVISION = V7_EFFORT_REVISION;

/** Why the chosen rung is (or is not) the action: `ok`; the anchor because the rung is unsupported / unverifiable; not on a ladder. */
export type RungCheck = "ok" | "rung_unsupported" | "registry_unknown" | "not_primary";

/** The ladder as served: a collapsed line (effortApplied false) serves only its anchor (the canonical rung). */
export function servedLadder(l: V7EffortLadder, anchor: string): { readonly actions: readonly string[]; readonly collapsed: boolean } {
  if (!l.effortApplied) return { actions: Object.freeze([anchor]), collapsed: true };
  return { actions: Object.freeze(l.efforts.map((e) => `${l.line}@${e}`)), collapsed: false };
}

/** The rung `selector` names, one step from the anchor and clamped to the ladder's ends. */
export function rungAt(actions: readonly string[], anchor: string, selector: V7EffortSelector): string {
  const i = actions.indexOf(anchor);
  if (i < 0) return anchor;
  const j = selector === "lower" ? Math.max(0, i - 1) : selector === "upper" ? Math.min(actions.length - 1, i + 1) : i;
  return actions[j]!;
}

/** The rung fact every row carries (§v7.5.3 Rows). */
export interface RungFact {
  readonly selector: V7EffortSelector;
  /** `jev`: a Jev answer chose between rows; `twin`: Jev was needed and unavailable (the deterministic row); `table`: no Jev input. */
  readonly source: "jev" | "twin" | "table";
  readonly ladder: readonly string[];
  readonly anchor: string;
  /** The action after the check (the anchor unless `check` is ok). */
  readonly rung: string;
  readonly collapsed: boolean;
  readonly check: RungCheck;
}

/** Choose and verify a rung. `supported` → true / false / null (registry unreadable): only a verified rung replaces the anchor. */
export function chooseRung(l: V7EffortLadder, anchor: string, selector: V7EffortSelector, source: RungFact["source"], supported: (action: string) => boolean | null): RungFact {
  const { actions, collapsed } = servedLadder(l, anchor);
  const want = rungAt(actions, anchor, selector);
  let rung = want, check: RungCheck = "ok";
  if (want !== anchor) {
    const s = supported(want);
    if (s !== true) { rung = anchor; check = s === false ? "rung_unsupported" : "registry_unknown"; }
  }
  return Object.freeze({ selector, source, ladder: actions, anchor, rung, collapsed, check });
}

// ---------------------------------------------------------------- main thread

export interface MainRungFact extends RungFact {
  readonly stage: V7EffortMainStage;
  readonly tier: V7Tier;
  /** Q-TIER probability mass above the tier (null = no Q-TIER answer). */
  readonly leanAbove: number | null;
}

/**
 * The main-thread rung for a tier pick: the stage row's `base`, or its `leanAbove` selector when the Q-TIER vector puts at
 * least `leanAboveMin` above the tier (the "planning or design" proxy: the strong option names architecture and design).
 * `action` is the tier's resolved action: only the primary tier action rides a ladder (an alternate or 1M clamp keeps its action).
 */
export function mainRung(e: V7EffortParams, i: {
  readonly stage: V7EffortMainStage; readonly tier: V7Tier; readonly action: string; readonly primary: string;
  readonly probabilities: Readonly<Record<string, number>> | null; readonly supported: (action: string) => boolean | null;
}): MainRungFact {
  const row = e.main.stages[i.stage];
  const r = V7_TIERS.indexOf(i.tier);
  const lean = i.probabilities === null ? null : V7_TIERS.slice(r + 1).reduce((s, t) => s + (i.probabilities![t] ?? 0), 0);
  const selector = lean !== null && lean >= e.main.leanAboveMin ? row.leanAbove : row.base;
  const source: RungFact["source"] = row.base === row.leanAbove ? "table" : lean === null ? "twin" : "jev";
  if (i.action !== i.primary) {
    return Object.freeze({ stage: i.stage, tier: i.tier, leanAbove: lean, selector, source, ladder: Object.freeze([i.action]), anchor: i.action, rung: i.action, collapsed: false, check: "not_primary" as const });
  }
  return Object.freeze({ stage: i.stage, tier: i.tier, leanAbove: lean, ...chooseRung(e.ladders.main[i.tier], i.primary, selector, source, i.supported) });
}

// ---------------------------------------------------------------- sub-agents

export interface SubagentRungFact extends RungFact {
  readonly role: V7EffortSubagentRole;
}

/** The sub-agent row: role, and an implement brief whose Jev Q-TIER said cheap (the floor raised it) is `implement_mechanical`. */
export function subagentEffortRole(role: "explore" | "implement" | "review", jevSaidCheapFloored: boolean): V7EffortSubagentRole {
  return role === "implement" && jevSaidCheapFloored ? "implement_mechanical" : role;
}

/** Effort rank comparison (exact action specs on one line): a ≥ b. */
export const effortAtLeast = (a: string, effort: string): boolean => EFFORT_LEVELS.indexOf(parseActionSpec(a).effort) >= EFFORT_LEVELS.indexOf(effort as never);
