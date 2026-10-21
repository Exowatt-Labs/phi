/**
 * Router v6 effort collapse (params.v6.effortCollapse; absent = off, every other digest unchanged). Groups of one model's
 * effort rungs the gateway serves as ONE configuration (eval/catalogue/effort-collapse-v1.json, backed by
 * eval/catalogue/applied-effort-probe-v1): the router proposes only the group's canonical rung, never moves between rungs
 * of a group (no EV, no cache cost: nothing changes on the wire that the provider applies), and logs the applied effort as
 * sent with the served effort `unknown` and `effortApplied: false`. Pure.
 */

import { EFFORT_LEVELS, type EffortLevel, type ExactAction } from "../contracts/core.ts";
import { RouterV41ContractError } from "./parse.ts";
import type { ActionPool } from "./types.ts";

export const EFFORT_COLLAPSE_REVISION = "effort-collapse/v1" as const;

export interface EffortCollapseGroup {
  readonly providerId: string;
  readonly modelId: string;
  /** Rungs served identically (≥ 2, EFFORT_LEVELS order). */
  readonly efforts: readonly EffortLevel[];
  /** The rung the router proposes (Phi's default thinking level for the model). */
  readonly canonical: EffortLevel;
}

export interface EffortCollapseParams {
  readonly revision: typeof EFFORT_COLLAPSE_REVISION;
  /** Pinned facts file (repo-relative path + sha256 of its bytes). */
  readonly evidence: { readonly path: string; readonly sha256: string };
  readonly groups: readonly EffortCollapseGroup[];
}

const fail = (w: string, why: string): never => { throw new RouterV41ContractError(w, why); };
function obj(v: unknown, w: string, keys: readonly string[]): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) fail(w, "must be an object");
  const o = v as Record<string, unknown>;
  for (const k of keys) if (!Object.hasOwn(o, k)) fail(w, `missing ${k}`);
  for (const k of Object.keys(o)) if (!keys.includes(k)) fail(w, `unknown key ${JSON.stringify(k)}`);
  return o;
}

/** Fail closed: unknown keys, an unknown effort, a canonical outside its group, < 2 rungs, or a model in two groups reject. */
export function parseEffortCollapseParams(raw: unknown, where = "params.v6.effortCollapse"): EffortCollapseParams {
  const o = obj(raw, where, ["revision", "evidence", "groups"]);
  if (o.revision !== EFFORT_COLLAPSE_REVISION) fail(`${where}.revision`, `must be ${EFFORT_COLLAPSE_REVISION}`);
  const ev = obj(o.evidence, `${where}.evidence`, ["path", "sha256"]);
  if (typeof ev.path !== "string" || ev.path === "") fail(`${where}.evidence.path`, "must be a non-empty string");
  if (typeof ev.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(ev.sha256)) fail(`${where}.evidence.sha256`, "must be 64 hex chars");
  if (!Array.isArray(o.groups) || o.groups.length === 0) fail(`${where}.groups`, "must be a non-empty array");
  const seen = new Set<string>();
  const groups = (o.groups as unknown[]).map((g, i): EffortCollapseGroup => {
    const w = `${where}.groups[${i}]`;
    const x = obj(g, w, ["model", "efforts", "canonical"]);
    const m = typeof x.model === "string" ? /^([^/\s]+)\/([^/@\s]+)$/.exec(x.model) : null;
    if (m === null) fail(`${w}.model`, "must be <provider>/<model>");
    if (seen.has(x.model as string)) fail(`${w}.model`, "a model may appear in one group only");
    seen.add(x.model as string);
    if (!Array.isArray(x.efforts) || x.efforts.length < 2 || x.efforts.some((e) => !(EFFORT_LEVELS as readonly unknown[]).includes(e)) || new Set(x.efforts).size !== x.efforts.length) {
      fail(`${w}.efforts`, `must be ≥ 2 distinct of ${EFFORT_LEVELS.join(",")}`);
    }
    if (!(x.efforts as unknown[]).includes(x.canonical)) fail(`${w}.canonical`, "must be one of the group's efforts");
    const efforts = [...(x.efforts as EffortLevel[])].sort((a, b) => EFFORT_LEVELS.indexOf(a) - EFFORT_LEVELS.indexOf(b));
    return Object.freeze({ providerId: m![1]!, modelId: m![2]!, efforts: Object.freeze(efforts), canonical: x.canonical as EffortLevel });
  });
  return Object.freeze({ revision: EFFORT_COLLAPSE_REVISION, evidence: Object.freeze({ path: ev.path as string, sha256: ev.sha256 as string }), groups: Object.freeze(groups) });
}

export function effortCollapseJson(p: EffortCollapseParams): Record<string, unknown> {
  return { revision: p.revision, evidence: { ...p.evidence }, groups: p.groups.map((g) => ({ model: `${g.providerId}/${g.modelId}`, efforts: [...g.efforts], canonical: g.canonical })) };
}

/** The group an exact action belongs to (null when its model is not collapsed or the rung is outside the group). */
export function collapseGroupOf(p: EffortCollapseParams | null | undefined, a: ExactAction): EffortCollapseGroup | null {
  if (p == null) return null;
  return p.groups.find((g) => g.providerId === a.providerId && g.modelId === a.modelId && g.efforts.includes(a.effort)) ?? null;
}

/** The canonical rung of `a`'s group, else `a` itself. */
export function canonicalAction(p: EffortCollapseParams | null | undefined, a: ExactAction): ExactAction {
  const g = collapseGroupOf(p, a);
  return g === null || g.canonical === a.effort ? a : Object.freeze({ providerId: a.providerId, modelId: a.modelId, effort: g.canonical });
}

/** Same served configuration: the same exact action, or two rungs of one collapsed group. */
export function sameServed(p: EffortCollapseParams | null | undefined, a: ExactAction, b: ExactAction): boolean {
  if (a.providerId === b.providerId && a.modelId === b.modelId && a.effort === b.effort) return true;
  const g = collapseGroupOf(p, a);
  return g !== null && g === collapseGroupOf(p, b);
}

/**
 * The pool the ladder ranks over: every non-canonical rung of a group whose canonical rung is in the pool is dropped, so
 * no up / down / fall-through step can land on a rung served like one already reachable (effort-first moves skip to the
 * next model). A group whose canonical rung is absent keeps its rungs (the model stays reachable). Order and ranks kept.
 */
export function collapsePool(p: EffortCollapseParams | null | undefined, pool: ActionPool): ActionPool {
  if (p == null) return pool;
  const has = (a: ExactAction) => pool.some((e) => e.action.providerId === a.providerId && e.action.modelId === a.modelId && e.action.effort === a.effort);
  const out = pool.filter((e) => {
    const g = collapseGroupOf(p, e.action);
    return g === null || g.canonical === e.action.effort || !has({ providerId: g.providerId, modelId: g.modelId, effort: g.canonical });
  });
  return out.length === pool.length ? pool : Object.freeze(out);
}

/** Decision-row marker for an applied action in a collapsed group (null otherwise): applied effort as sent, served unknown. */
export function effortTruth(p: EffortCollapseParams | null | undefined, applied: ExactAction | undefined): {
  readonly effortApplied: false; readonly appliedEffort: EffortLevel; readonly servedEffort: "unknown"; readonly group: string; readonly canonical: EffortLevel; readonly evidence: string;
} | null {
  if (applied === undefined) return null;
  const g = collapseGroupOf(p, applied);
  if (g === null) return null;
  return Object.freeze({ effortApplied: false as const, appliedEffort: applied.effort, servedEffort: "unknown" as const, group: `${g.providerId}/${g.modelId}@{${g.efforts.join(",")}}`, canonical: g.canonical, evidence: p!.evidence.path });
}
