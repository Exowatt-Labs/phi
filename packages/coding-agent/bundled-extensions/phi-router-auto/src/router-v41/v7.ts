/**
 * Router v7 params (docs/spec/router-v7.md §v7.15). Contract: v7-types.ts.
 * - parseV7Params: fail-closed `params.v7` section (unknown key, missing key, value outside its set → RouterV7ContractError).
 * - assertV7Base: the section against the shared v4.1 sections it rides on (pool, coding gate, serving, shadow switch);
 *   every v6-only mechanism is refused in a v7 arm (Appendix A "left behind").
 * - parseTierOfActionTable: the digest-pinned tierOfAction file.
 * - resolveV7Rollback: `PHI_ROUTER_V7=off` → the pinned router:v6-next params (§v7.2).
 * No imports from parse.ts (parse.ts calls this module).
 */

import { EFFORT_LEVELS, type ExactAction } from "../contracts/core.ts";
import { digestOf } from "../contracts/digest.ts";
import { formatActionSpec, parseActionSpec } from "../catalogue/selectable.ts";
import type { EffortCollapseParams } from "./effort-collapse.ts";
import { parseSubagentShadowParams } from "./subagent-shadow-types.ts";
import {
  ROUTER_V7_REVISION, RouterV7ContractError, V7_AUTHORITIES, V7_CACHE_FAMILIES, V7_CACHE_STATE_REVISIONS, V7_CACHE_TTL_REVISION, V7_COMPACTION_MID_TASK,
  V7_COMPACTION_TURN_START, V7_COST_GUARDS, V7_EFFORT_COLLAPSE, V7_EFFORT_COLLAPSE_PARAMS, V7_COST_TABLE_REVISION, V7_FACETS_MAX, V7_FACETS_REVISION, V7_FLOOR_SCOPE_REVISION, V7_FLOOR_SCOPES, V7_GUARD_MODES, V7_GUARD_MODES_INHERITED, V7_GUARDS,
  V7_GUARDS_NEVER_BLOCK, V7_INHERITED_GUARD_REVISION, V7_LIVEAB_ARMS, V7_LIVEAB_INTERIMS, V7_LIVEAB_REVISION, V7_LIVEAB_UNITS, V7_MAIN_FACETS,
  V7_PIN_DETECTOR_JEV_REVISION, V7_PIN_DETECTOR_REVISION, V7_QUESTION_REVISION, V7_REVIEW_FLOORS, V7_REALIZED_TOKENS_IDS, V7_RELATION_REVISION, V7_ROLLBACK_ENV, V7_ROLLBACK_TARGETS, V7_SUBAGENT_FACETS,
  V7_SUBAGENT_RUNGS, V7_SWITCH_COST_REVISION, V7_SWITCH_KEYS, V7_TIER_OF_ACTION_REVISION, V7_TIER_OF_ACTION_SCHEMA, V7_TIERS, V7_TOKEN_RATIO_IDS,
  V7_EFFORT_MAIN_STAGES, V7_EFFORT_REVISION, V7_EFFORT_ROUTING, V7_EFFORT_SELECTORS, V7_EFFORT_SUBAGENT_ROLES, V7_USER_CHANNEL_REVISION, type V7UserChannelParams,
  type V7EffortLadder, type V7EffortParams, type V7Guard, type V7GuardMode, type V7LiveAbParams, type V7Params, type V7SubagentParams, type V7Switches, type V7Tier,
} from "./v7-types.ts";

type Obj = Record<string, unknown>;
const fail = (where: string, why: string): never => { throw new RouterV7ContractError(where, why); };

function obj(v: unknown, where: string, keys: readonly string[], optional: readonly string[] = []): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) fail(where, "not an object");
  const o = v as Obj;
  for (const k of Object.keys(o)) if (!keys.includes(k) && !optional.includes(k)) fail(where, `unknown key ${JSON.stringify(k)}`);
  for (const k of keys) if (!Object.hasOwn(o, k)) fail(where, `missing key ${JSON.stringify(k)}`);
  return o;
}
/** An open record (keys validated by the caller). */
function record(v: unknown, where: string): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) fail(where, "not an object");
  return v as Obj;
}
/** A record whose keys are drawn from `allowed` (all optional). */
function subset(v: unknown, where: string, allowed: readonly string[]): Obj { return obj(v, where, [], allowed); }
const str = (v: unknown, where: string): string => (typeof v === "string" && v.trim() !== "" ? v : fail(where, "not a non-empty string"));
const bool = (v: unknown, where: string): boolean => (typeof v === "boolean" ? v : fail(where, "not a boolean"));
function num(v: unknown, where: string, lo: number, hi: number): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < lo || v > hi) fail(where, `not a number in [${lo}, ${hi}]`);
  return v as number;
}
function int(v: unknown, where: string, lo: number, hi: number): number {
  const n = num(v, where, lo, hi);
  if (!Number.isInteger(n)) fail(where, "not an integer");
  return n;
}
function oneOf<T extends string>(v: unknown, set: readonly T[], where: string): T {
  if (typeof v !== "string" || !(set as readonly string[]).includes(v)) fail(where, `must be one of ${set.join(", ")}`);
  return v as T;
}
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const digest = (v: unknown, where: string): string => (typeof v === "string" && DIGEST.test(v) ? v : fail(where, "must be sha256:<64 hex>"));
function list<T extends string>(v: unknown, set: readonly T[], where: string): T[] {
  if (!Array.isArray(v)) fail(where, "not an array");
  const out = (v as unknown[]).map((x, i) => oneOf(x, set, `${where}[${i}]`));
  if (new Set(out).size !== out.length) fail(where, "duplicate entries");
  return out;
}
/** A tier action: exact `provider/model@effort`; on an effort-collapsed model only the canonical rung (§v7.3 "effort collapsed"). */
function tierAction(v: unknown, where: string, collapse: EffortCollapseParams): string {
  const s = str(v, where);
  let a: ExactAction;
  try { a = parseActionSpec(s); } catch (e) { return fail(where, (e as Error).message); }
  const g = collapse.groups.find((x) => x.providerId === a.providerId && x.modelId === a.modelId);
  if (g !== undefined && g.efforts.includes(a.effort) && a.effort !== g.canonical) fail(where, `${s}: ${a.providerId}/${a.modelId} is effort-collapsed; use its canonical rung @${g.canonical}`);
  return formatActionSpec(a);
}

// ---------------------------------------------------------------- section

const TOP_KEYS = ["revision", "tiers", "defaultTier", "jevTierFloor", "jevTierFloorScope", "simpleQuestionAction", "deadlineMs", "relation", "question", "cacheState", "switchCost",
  "coldRepick", "compaction", "facets", "inheritedDefaultGuard", "longContext", "effortCollapse", "switches", "freshSessionHint", "jevConcurrency"] as const;

/** params.v7.effortCollapse names the pinned catalogue file; anything else (an edited path or digest, an inline table) is refused. */
function pinnedEffortCollapse(raw: unknown, where: string): EffortCollapseParams {
  const o = obj(raw, where, ["revision", "path", "sha256"]);
  if (o.revision !== V7_EFFORT_COLLAPSE.revision) fail(`${where}.revision`, `must be ${V7_EFFORT_COLLAPSE.revision}`);
  if (o.path !== V7_EFFORT_COLLAPSE.path) fail(`${where}.path`, `must be ${V7_EFFORT_COLLAPSE.path}`);
  if (o.sha256 !== V7_EFFORT_COLLAPSE.sha256) fail(`${where}.sha256`, `must be the pinned ${V7_EFFORT_COLLAPSE.sha256}`);
  return V7_EFFORT_COLLAPSE_PARAMS;
}

/** Exact native tool names: no globs, no case folding (matched by string equality only). */
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;
/**
 * §v7.4.1 params.v7.userChannel: `{ revision: "user-channel/v1", tools: [exact names] }`. Any invalid value (unknown key,
 * other revision, non-array, a non-string or malformed name, duplicates) fails closed for this feature only: the section
 * parses to `tools: []` with the error, and the rest of params.v7 is unaffected.
 */
export function parseV7UserChannel(raw: unknown, where = "params.v7.userChannel"): V7UserChannelParams {
  try {
    const o = obj(raw, where, ["revision", "tools"]);
    if (o.revision !== V7_USER_CHANNEL_REVISION) fail(`${where}.revision`, `must be ${V7_USER_CHANNEL_REVISION}`);
    if (!Array.isArray(o.tools) || o.tools.length > 16) fail(`${where}.tools`, "must be an array of ≤ 16 exact tool names");
    const tools = o.tools as unknown[];
    tools.forEach((t, i) => { if (typeof t !== "string" || !TOOL_NAME.test(t)) fail(`${where}.tools[${i}]`, "not an exact tool name"); });
    if (new Set(tools).size !== tools.length) fail(`${where}.tools`, "duplicate tool name");
    return Object.freeze({ revision: V7_USER_CHANNEL_REVISION, tools: Object.freeze([...tools as string[]]), error: null });
  } catch (error) {
    if (!(error instanceof RouterV7ContractError)) throw error;
    return Object.freeze({ revision: V7_USER_CHANNEL_REVISION, tools: Object.freeze([]), error: String(error.message).slice(0, 200) });
  }
}

/** Fail-closed parser of `params.v7` (§v7.15 schema and parse constraints that need only the section). */
export function parseV7Params(raw: unknown, where = "params.v7"): V7Params {
  const o = obj(raw, where, TOP_KEYS, ["subagents", "cheapCitations", "effort", "userChannel"]);
  if (o.revision !== ROUTER_V7_REVISION) fail(`${where}.revision`, `must be ${ROUTER_V7_REVISION}`);
  const effortCollapse = pinnedEffortCollapse(o.effortCollapse, `${where}.effortCollapse`);

  const t = obj(o.tiers, `${where}.tiers`, ["main", "subagent", "tierOfAction"]);
  const main = obj(t.main, `${where}.tiers.main`, [...V7_TIERS, "alternates"]);
  const mainAlt = subset(main.alternates, `${where}.tiers.main.alternates`, V7_TIERS);
  const sub = obj(t.subagent, `${where}.tiers.subagent`, [...V7_SUBAGENT_RUNGS, "alternates"]);
  const subAlt = subset(sub.alternates, `${where}.tiers.subagent.alternates`, V7_SUBAGENT_RUNGS);
  const tiersMain = Object.fromEntries(V7_TIERS.map((k) => [k, tierAction(main[k], `${where}.tiers.main.${k}`, effortCollapse)]));
  const tiersSub = Object.fromEntries(V7_SUBAGENT_RUNGS.map((k) => [k, tierAction(sub[k], `${where}.tiers.subagent.${k}`, effortCollapse)]));
  const alt = (a: Obj, prim: Record<string, string>, w: string) => Object.fromEntries(Object.entries(a).map(([k, v]) => {
    const s = tierAction(v, `${w}.${k}`, effortCollapse);
    if (s === prim[k]) fail(`${w}.${k}`, "an alternate must differ from its tier's action");
    return [k, s];
  }));
  const mainAlternates = alt(mainAlt, tiersMain, `${where}.tiers.main.alternates`);
  const subAlternates = alt(subAlt, tiersSub, `${where}.tiers.subagent.alternates`);
  const toa = obj(t.tierOfAction, `${where}.tiers.tierOfAction`, ["revision", "file", "digest"]);
  if (toa.revision !== V7_TIER_OF_ACTION_REVISION) fail(`${where}.tiers.tierOfAction.revision`, `must be ${V7_TIER_OF_ACTION_REVISION}`);

  const r = obj(o.relation, `${where}.relation`, ["revision", "questionFile", "questionFileDigest", "newTaskThreshold", "correctionThreshold", "idleNewTaskMs"]);
  if (r.revision !== V7_RELATION_REVISION) fail(`${where}.relation.revision`, `must be ${V7_RELATION_REVISION}`);
  const q = obj(o.question, `${where}.question`, ["revision", "file", "digest", "inputChars", "rotations"]);
  if (q.revision !== V7_QUESTION_REVISION) fail(`${where}.question.revision`, `must be ${V7_QUESTION_REVISION}`);

  const cs = obj(o.cacheState, `${where}.cacheState`, ["revision", "cacheTtl", "minCacheableInput"]);
  const cacheRevision = oneOf(cs.revision, V7_CACHE_STATE_REVISIONS, `${where}.cacheState.revision`);
  const ttl = obj(cs.cacheTtl, `${where}.cacheState.cacheTtl`, ["revision", "familyTtlMs"]);
  if (ttl.revision !== V7_CACHE_TTL_REVISION) fail(`${where}.cacheState.cacheTtl.revision`, `must be ${V7_CACHE_TTL_REVISION}`);
  const fam = (v: unknown, w: string, lo: number, hi: number) => {
    const x = obj(v, w, V7_CACHE_FAMILIES);
    return Object.freeze(Object.fromEntries(V7_CACHE_FAMILIES.map((f) => [f, int(x[f], `${w}.${f}`, lo, hi)]))) as Record<(typeof V7_CACHE_FAMILIES)[number], number>;
  };

  const sc = obj(o.switchCost, `${where}.switchCost`, ["revision", "remainingCalls", "realizedTokens", "tokenRatio"]);
  if (sc.revision !== V7_SWITCH_COST_REVISION) fail(`${where}.switchCost.revision`, `must be ${V7_SWITCH_COST_REVISION}`);
  const rc = obj(sc.remainingCalls, `${where}.switchCost.remainingCalls`, ["file", "digest", "fallbackMedian"]);

  const cr = obj(o.coldRepick, `${where}.coldRepick`, ["enabled"]);
  const cp = obj(o.compaction, `${where}.compaction`, ["turnStart", "midTask"]);
  const compaction = { turnStart: oneOf(cp.turnStart, V7_COMPACTION_TURN_START, `${where}.compaction.turnStart`), midTask: oneOf(cp.midTask, V7_COMPACTION_MID_TASK, `${where}.compaction.midTask`) };

  const fc = obj(o.facets, `${where}.facets`, ["revision", "max", "main", "files", "digests"]);
  if (fc.revision !== V7_FACETS_REVISION) fail(`${where}.facets.revision`, `must be ${V7_FACETS_REVISION}`);
  const facetMax = int(fc.max, `${where}.facets.max`, 0, V7_FACETS_MAX);
  const mainFacets = list(fc.main, V7_MAIN_FACETS, `${where}.facets.main`);
  const mainFiles = subset(fc.files, `${where}.facets.files`, V7_MAIN_FACETS);
  for (const [k, v] of Object.entries(mainFiles)) str(v, `${where}.facets.files.${k}`);
  const facetDigests = subset(fc.digests, `${where}.facets.digests`, [...V7_MAIN_FACETS, ...V7_SUBAGENT_FACETS]);
  for (const [k, v] of Object.entries(facetDigests)) digest(v, `${where}.facets.digests.${k}`);
  if (mainFacets.length > facetMax) fail(`${where}.facets.main`, `more than facets.max (${facetMax}) facets`);
  for (const f of mainFacets) {
    if (mainFiles[f] === undefined) fail(`${where}.facets.main`, `facet ${f} has no question file (facets.files.${f})`);
    if (facetDigests[f] === undefined) fail(`${where}.facets.main`, `facet ${f} has no digest-pinned question file (facets.digests.${f})`);
  }

  const ig = obj(o.inheritedDefaultGuard, `${where}.inheritedDefaultGuard`, ["revision", "mode"]);
  if (ig.revision !== V7_INHERITED_GUARD_REVISION) fail(`${where}.inheritedDefaultGuard.revision`, `must be ${V7_INHERITED_GUARD_REVISION}`);
  const lc = obj(o.longContext, `${where}.longContext`, ["safetyMarginTokens", "oneM"]);
  const oneM = str(lc.oneM, `${where}.longContext.oneM`);
  if (!/^exowatt-1m\/[A-Za-z0-9._-]+$/.test(oneM)) fail(`${where}.longContext.oneM`, "must be exowatt-1m/<model>");

  const switches = parseV7Switches(o.switches, `${where}.switches`, effortCollapse);
  const defaultTier = oneOf(o.defaultTier, V7_TIERS, `${where}.defaultTier`);
  const jevTierFloor = oneOf(o.jevTierFloor, V7_TIERS, `${where}.jevTierFloor`);
  const subagents = o.subagents === undefined ? null : parseV7Subagents(o.subagents, `${where}.subagents`, facetMax, facetDigests, jevTierFloor);
  const jevTierFloorScope = parseFloorScope(o.jevTierFloorScope, `${where}.jevTierFloorScope`);
  let cheapCitations: string[] | null = null;
  if (o.cheapCitations !== undefined) {
    if (!Array.isArray(o.cheapCitations) || o.cheapCitations.length === 0) fail(`${where}.cheapCitations`, "must name at least one ledger line");
    cheapCitations = (o.cheapCitations as unknown[]).map((x, i) => str(x, `${where}.cheapCitations[${i}]`));
  }
  // §v7.3: the floor (and a cheap default) is lifted only by a params change citing the ledger lines.
  // The sub-agent floor has its own citations (subagents.cheapCitations, checked in parseV7Subagents).
  const cheapAt = [["jevTierFloor", jevTierFloor], ["defaultTier", defaultTier], ["subagents.defaultTier", subagents?.defaultTier]].filter(([, t]) => t === "cheap").map(([k]) => k!);
  for (const k of cheapAt) if (cheapCitations === null) fail(`${where}.${k}`, `cheap requires ${where}.cheapCitations (the ledger lines that lift the floor, §v7.3)`);
  if (cheapCitations !== null && cheapAt.length === 0) fail(`${where}.cheapCitations`, "only with a cheap jevTierFloor or default tier");
  // A lifted main floor is audited through the involves_code fact (codeFloor.wouldFloor), which scope all does not ask.
  if (jevTierFloor === "cheap" && jevTierFloorScope.scope === "all") fail(`${where}.jevTierFloorScope`, "scope all with a lifted jevTierFloor (cheap) is refused: the lift is audited through involves_code (scope involves_code)");

  const p: V7Params = Object.freeze({
    revision: ROUTER_V7_REVISION,
    tiers: Object.freeze({
      main: Object.freeze({ ...tiersMain, alternates: Object.freeze(mainAlternates) }) as V7Params["tiers"]["main"],
      subagent: Object.freeze({ ...tiersSub, alternates: Object.freeze(subAlternates) }) as V7Params["tiers"]["subagent"],
      tierOfAction: Object.freeze({ revision: V7_TIER_OF_ACTION_REVISION, file: str(toa.file, `${where}.tiers.tierOfAction.file`), digest: digest(toa.digest, `${where}.tiers.tierOfAction.digest`) }),
    }),
    defaultTier, jevTierFloor, jevTierFloorScope, cheapCitations: cheapCitations === null ? null : Object.freeze(cheapCitations),
    simpleQuestionAction: tierAction(o.simpleQuestionAction, `${where}.simpleQuestionAction`, effortCollapse),
    deadlineMs: int(o.deadlineMs, `${where}.deadlineMs`, 100, 60_000),
    relation: Object.freeze({ revision: V7_RELATION_REVISION, questionFile: str(r.questionFile, `${where}.relation.questionFile`), questionFileDigest: digest(r.questionFileDigest, `${where}.relation.questionFileDigest`),
      newTaskThreshold: num(r.newTaskThreshold, `${where}.relation.newTaskThreshold`, 0, 1), correctionThreshold: num(r.correctionThreshold, `${where}.relation.correctionThreshold`, 0, 1),
      idleNewTaskMs: int(r.idleNewTaskMs, `${where}.relation.idleNewTaskMs`, 0, 86_400_000) }),
    question: Object.freeze({ revision: V7_QUESTION_REVISION, file: str(q.file, `${where}.question.file`), digest: digest(q.digest, `${where}.question.digest`),
      inputChars: int(q.inputChars, `${where}.question.inputChars`, 1, 200_000), rotations: int(q.rotations, `${where}.question.rotations`, 1, 8) }),
    cacheState: Object.freeze({ revision: cacheRevision,
      cacheTtl: Object.freeze({ revision: V7_CACHE_TTL_REVISION, familyTtlMs: fam(ttl.familyTtlMs, `${where}.cacheState.cacheTtl.familyTtlMs`, 1, 86_400_000) }),
      minCacheableInput: fam(cs.minCacheableInput, `${where}.cacheState.minCacheableInput`, 0, 1_000_000) }),
    switchCost: Object.freeze({ revision: V7_SWITCH_COST_REVISION,
      remainingCalls: Object.freeze({ file: str(rc.file, `${where}.switchCost.remainingCalls.file`), digest: rc.digest === null ? null : digest(rc.digest, `${where}.switchCost.remainingCalls.digest`),
        fallbackMedian: int(rc.fallbackMedian, `${where}.switchCost.remainingCalls.fallbackMedian`, 1, 10_000) }),
      realizedTokens: oneOf(sc.realizedTokens, V7_REALIZED_TOKENS_IDS, `${where}.switchCost.realizedTokens`),
      tokenRatio: oneOf(sc.tokenRatio, V7_TOKEN_RATIO_IDS, `${where}.switchCost.tokenRatio`) }),
    coldRepick: Object.freeze({ enabled: bool(cr.enabled, `${where}.coldRepick.enabled`) }),
    compaction: Object.freeze(compaction),
    facets: Object.freeze({ revision: V7_FACETS_REVISION, max: facetMax, main: Object.freeze(mainFacets), files: Object.freeze(mainFiles as Record<string, string>), digests: Object.freeze(facetDigests as Record<string, string>) }),
    inheritedDefaultGuard: Object.freeze({ revision: V7_INHERITED_GUARD_REVISION, mode: oneOf(ig.mode, V7_GUARD_MODES_INHERITED, `${where}.inheritedDefaultGuard.mode`) }),
    longContext: Object.freeze({ safetyMarginTokens: int(lc.safetyMarginTokens, `${where}.longContext.safetyMarginTokens`, 0, 1_000_000), oneM }),
    effortCollapse,
    subagents,
    switches,
    jevConcurrency: int(o.jevConcurrency, `${where}.jevConcurrency`, 1, 64),
    freshSessionHint: (() => {
      const h = obj(o.freshSessionHint, `${where}.freshSessionHint`, ["mode", "minContextTokens"]);
      return Object.freeze({ mode: oneOf(h.mode, ["log", "off"] as const, `${where}.freshSessionHint.mode`), minContextTokens: int(h.minContextTokens, `${where}.freshSessionHint.minContextTokens`, 0, 10_000_000) });
    })(),
    effort: o.effort === undefined ? null : parseV7Effort(o.effort, `${where}.effort`, tiersMain, tiersSub, effortCollapse),
    ...(o.userChannel === undefined ? {} : { userChannel: parseV7UserChannel(o.userChannel, `${where}.userChannel`) }),
  });
  assertV7SectionConstraints(p, where);
  return p;
}

/**
 * §v7.5.3 effort ladders (amendment 2026-10-15). Each ladder is the tier action's own model line with efforts strictly
 * increasing; the tier action's effort (the anchor) is one of them. `effortApplied` restates the pinned effort-collapse
 * table: false exactly on a collapsed line (then the ladder serves only the canonical rung), so a ladder can never emit
 * an effort the gateway does not apply.
 */
function parseV7Effort(raw: unknown, where: string, main: Record<string, string>, sub: Record<string, string>, collapse: EffortCollapseParams): V7EffortParams {
  const o = obj(raw, where, ["revision", "effortRouting", "ladders", "main", "subagent"]);
  if (o.revision !== V7_EFFORT_REVISION) fail(`${where}.revision`, `must be ${V7_EFFORT_REVISION}`);
  const effortRouting = oneOf(o.effortRouting, V7_EFFORT_ROUTING, `${where}.effortRouting`);
  const l = obj(o.ladders, `${where}.ladders`, ["main", "subagent"]);
  const ladder = (v: unknown, w: string, anchor: string): V7EffortLadder => {
    const x = obj(v, w, ["line", "efforts", "effortApplied"]);
    const line = str(x.line, `${w}.line`);
    const a = parseActionSpec(anchor);
    if (line !== `${a.providerId}/${a.modelId}`) fail(`${w}.line`, `must be the tier action's line ${a.providerId}/${a.modelId}`);
    if (!Array.isArray(x.efforts) || x.efforts.length === 0) fail(`${w}.efforts`, "must be a non-empty array");
    const efforts = (x.efforts as unknown[]).map((e, i) => oneOf(e, EFFORT_LEVELS, `${w}.efforts[${i}]`));
    for (let i = 1; i < efforts.length; i++) if (EFFORT_LEVELS.indexOf(efforts[i]!) <= EFFORT_LEVELS.indexOf(efforts[i - 1]!)) fail(`${w}.efforts`, "must be strictly increasing (low → high)");
    if (!efforts.includes(a.effort)) fail(`${w}.efforts`, `must contain the tier action's effort ${a.effort} (the anchor)`);
    const applied = bool(x.effortApplied, `${w}.effortApplied`);
    const g = collapse.groups.find((y) => y.providerId === a.providerId && y.modelId === a.modelId);
    if (applied !== (g === undefined)) fail(`${w}.effortApplied`, `must be ${g === undefined} (${line} is ${g === undefined ? "not " : ""}effort-collapsed in ${collapse.revision})`);
    if (g !== undefined) for (const e of efforts) if (!g.efforts.includes(e)) fail(`${w}.efforts`, `${e} is not in ${line}'s collapsed group`);
    return Object.freeze({ line, efforts: Object.freeze(efforts), effortApplied: applied });
  };
  const lm = obj(l.main, `${where}.ladders.main`, V7_TIERS);
  const ls = obj(l.subagent, `${where}.ladders.subagent`, V7_SUBAGENT_RUNGS);
  const m = obj(o.main, `${where}.main`, ["leanAboveMin", "stages"]);
  const st = obj(m.stages, `${where}.main.stages`, V7_EFFORT_MAIN_STAGES);
  const sa = obj(o.subagent, `${where}.subagent`, ["roles"]);
  const ro = obj(sa.roles, `${where}.subagent.roles`, V7_EFFORT_SUBAGENT_ROLES);
  return Object.freeze({
    revision: V7_EFFORT_REVISION, effortRouting,
    ladders: Object.freeze({
      main: Object.freeze(Object.fromEntries(V7_TIERS.map((k) => [k, ladder(lm[k], `${where}.ladders.main.${k}`, main[k]!)]))) as V7EffortParams["ladders"]["main"],
      subagent: Object.freeze(Object.fromEntries(V7_SUBAGENT_RUNGS.map((k) => [k, ladder(ls[k], `${where}.ladders.subagent.${k}`, sub[k]!)]))) as V7EffortParams["ladders"]["subagent"],
    }),
    main: Object.freeze({
      leanAboveMin: (() => { const n = num(m.leanAboveMin, `${where}.main.leanAboveMin`, 0, 1); if (n === 0) fail(`${where}.main.leanAboveMin`, "must be > 0"); return n; })(),
      stages: Object.freeze(Object.fromEntries(V7_EFFORT_MAIN_STAGES.map((k) => {
        const r = obj(st[k], `${where}.main.stages.${k}`, ["base", "leanAbove"]);
        // The main thread never goes below its tier action (V7-CHEAP-DEFAULT-V1): `lower` is refused in a main stage.
        const MAIN = V7_EFFORT_SELECTORS.filter((x) => x !== "lower");
        return [k, Object.freeze({ base: oneOf(r.base, MAIN, `${where}.main.stages.${k}.base`), leanAbove: oneOf(r.leanAbove, MAIN, `${where}.main.stages.${k}.leanAbove`) })];
      }))) as V7EffortParams["main"]["stages"],
    }),
    subagent: Object.freeze({ roles: Object.freeze(Object.fromEntries(V7_EFFORT_SUBAGENT_ROLES.map((k) => [k, oneOf(ro[k], V7_EFFORT_SELECTORS, `${where}.subagent.roles.${k}`)]))) as V7EffortParams["subagent"]["roles"] }),
  });
}

/** Every exact action a ladder can serve (collapsed ladders serve only their anchor); empty when the section is absent. */
export function v7EffortLadderActions(p: Pick<V7Params, "effort" | "tiers">): { readonly key: string; readonly action: string; readonly anchor: string }[] {
  const e = p.effort;
  if (e === null) return [];
  const out: { key: string; action: string; anchor: string }[] = [];
  const add = (scope: "main" | "subagent", k: string, l: V7EffortLadder, anchor: string) => {
    if (!l.effortApplied) return;
    for (const eff of l.efforts) { const a = `${l.line}@${eff}`; if (a !== anchor) out.push({ key: `effort.ladders.${scope}.${k}`, action: a, anchor }); }
  };
  for (const k of V7_TIERS) add("main", k, e.ladders.main[k], p.tiers.main[k]);
  for (const k of V7_SUBAGENT_RUNGS) add("subagent", k, e.ladders.subagent[k], p.tiers.subagent[k]);
  return out;
}

/** §v7.3 floor scope: `all` (no question file) or `involves_code` (a digest-pinned facet question file). */
function parseFloorScope(raw: unknown, where: string): V7Params["jevTierFloorScope"] {
  const o = obj(raw, where, ["revision", "scope", "file", "digest"]);
  if (o.revision !== V7_FLOOR_SCOPE_REVISION) fail(`${where}.revision`, `must be ${V7_FLOOR_SCOPE_REVISION}`);
  const scope = oneOf(o.scope, V7_FLOOR_SCOPES, `${where}.scope`);
  if (scope === "all") {
    if (o.file !== null || o.digest !== null) fail(where, "scope all takes no question file (file and digest null)");
    return Object.freeze({ revision: V7_FLOOR_SCOPE_REVISION, scope, file: null, digest: null });
  }
  return Object.freeze({ revision: V7_FLOOR_SCOPE_REVISION, scope, file: str(o.file, `${where}.file`), digest: digest(o.digest, `${where}.digest`) });
}

function parseV7Switches(raw: unknown, where: string, collapse: EffortCollapseParams): V7Switches {
  const s = obj(raw, where, V7_SWITCH_KEYS);
  const b = (k: (typeof V7_SWITCH_KEYS)[number]) => bool(s[k], `${where}.${k}`);
  if (s.testSignals !== "general") fail(`${where}.testSignals`, "must be \"general\" (test-signals/general-v1)");
  return Object.freeze({
    turnRouting: b("turnRouting"), coldRepick: b("coldRepick"), compactionRepick: b("compactionRepick"), inheritedDefaultGuard: b("inheritedDefaultGuard"), subagentRouting: b("subagentRouting"),
    codingGate: b("codingGate"), codingGateNoLadderStop: b("codingGateNoLadderStop"), codingGateHomeCreates: b("codingGateHomeCreates"), codingGateJev: b("codingGateJev"),
    servingFallback: b("servingFallback"), servingRefusalFallback: b("servingRefusalFallback"), allowCrossFamilyFallback: b("allowCrossFamilyFallback"),
    testSignals: "general" as const, outcomeProxies: b("outcomeProxies"), feedbackCommand: b("feedbackCommand"), goodBadCommand: b("goodBadCommand"), logTaskType: b("logTaskType"),
    shadowOnly: b("shadowOnly"),
    liveAB: s.liveAB === null ? null : parseV7LiveAb(s.liveAB, `${where}.liveAB`, collapse),
    turnReassess: b("turnReassess"), turnReassessDown: b("turnReassessDown"),
  });
}

function parseV7LiveAb(raw: unknown, where: string, collapse: EffortCollapseParams): V7LiveAbParams {
  const o = obj(raw, where, ["revision", "unit", "seed", "weights", "control", "random2", "plannedUnits", "interim"]);
  if (o.revision !== V7_LIVEAB_REVISION) fail(`${where}.revision`, `must be ${V7_LIVEAB_REVISION}`);
  const w = obj(o.weights, `${where}.weights`, V7_LIVEAB_ARMS);
  const weights = Object.fromEntries(V7_LIVEAB_ARMS.map((k) => [k, int(w[k], `${where}.weights.${k}`, 0, 1000)])) as Record<(typeof V7_LIVEAB_ARMS)[number], number>;
  if (weights.router === 0 || weights.control === 0) fail(`${where}.weights`, "router and control must both have a positive weight");
  const c = obj(o.control, `${where}.control`, ["action", "authority", "guards"]);
  if (c.authority !== "respect_brief") fail(`${where}.control.authority`, "the control arm runs under respect_brief (§v7.14.1)");
  const g = obj(c.guards, `${where}.control.guards`, V7_GUARDS);
  const guards = Object.fromEntries(V7_GUARDS.map((k) => {
    const m = oneOf(g[k], V7_GUARD_MODES, `${where}.control.guards.${k}`);
    if (m === "block") fail(`${where}.control.guards.${k}`, "the control arm has no guard in block (§v7.15)");
    return [k, m];
  })) as Record<V7Guard, "log" | "off">;
  if (!Array.isArray(o.random2) || o.random2.length !== 2) fail(`${where}.random2`, "must be two actions");
  const r2 = (o.random2 as unknown[]).map((x, i) => tierAction(x, `${where}.random2[${i}]`, collapse));
  if (r2[0] === r2[1]) fail(`${where}.random2`, "the two actions must differ");
  return Object.freeze({
    revision: V7_LIVEAB_REVISION, unit: oneOf(o.unit, V7_LIVEAB_UNITS, `${where}.unit`), seed: str(o.seed, `${where}.seed`), weights: Object.freeze(weights),
    control: Object.freeze({ action: tierAction(c.action, `${where}.control.action`, collapse), authority: "respect_brief" as const, guards: Object.freeze(guards) }),
    random2: Object.freeze([r2[0]!, r2[1]!]) as readonly [string, string],
    plannedUnits: o.plannedUnits === null ? null : int(o.plannedUnits, `${where}.plannedUnits`, 1, 10_000_000),
    interim: oneOf(o.interim, V7_LIVEAB_INTERIMS, `${where}.interim`),
  });
}

const SUBAGENT_KEYS = ["authority", "defaultTier", "jevConcurrency", "facets", "facetFiles", "roles", "effortFloor", "noRaise", "costTable", "caps", "guards", "depthLimit",
  "guidance", "pinDetector", "hintFiles", "shadow"] as const;

function parseV7Subagents(raw: unknown, where: string, facetMax: number, facetDigests: Obj, mainFloor: V7Tier): V7SubagentParams {
  const o = obj(raw, where, SUBAGENT_KEYS, ["review", "deadlineMs", "jevTierFloor", "cheapCitations"]);
  // The sub-agent floor is its own key (2026-10-13): absent = the main floor, refused absent when the main floor is lifted.
  if (o.jevTierFloor === undefined && mainFloor === "cheap") fail(`${where}.jevTierFloor`, "required when params.v7.jevTierFloor is cheap (lifting the main-thread floor never lifts the sub-agent floor implicitly)");
  const jevTierFloor = o.jevTierFloor === undefined ? mainFloor : oneOf(o.jevTierFloor, V7_TIERS, `${where}.jevTierFloor`);
  // ...and its own citations: the main thread's never lift it (V7-SUBAGENT-TIER-V1 is the sub-agent evidence).
  let subCitations: string[] | null = null;
  if (o.cheapCitations !== undefined) {
    if (!Array.isArray(o.cheapCitations) || o.cheapCitations.length === 0) fail(`${where}.cheapCitations`, "must name at least one ledger line");
    subCitations = (o.cheapCitations as unknown[]).map((x, i) => str(x, `${where}.cheapCitations[${i}]`));
  }
  if (o.jevTierFloor !== undefined && jevTierFloor === "cheap" && subCitations === null) fail(`${where}.jevTierFloor`, `cheap requires ${where}.cheapCitations (the ledger lines that lift the sub-agent floor, §v7.8.2)`);
  if (subCitations !== null && !(o.jevTierFloor !== undefined && jevTierFloor === "cheap")) fail(`${where}.cheapCitations`, "only with a cheap subagents.jevTierFloor");
  const facets = list(o.facets, V7_SUBAGENT_FACETS, `${where}.facets`);
  if (facets.length > facetMax) fail(`${where}.facets`, `more than facets.max (${facetMax}) facets`);
  const facetFiles = subset(o.facetFiles, `${where}.facetFiles`, V7_SUBAGENT_FACETS);
  for (const [k, v] of Object.entries(facetFiles)) str(v, `${where}.facetFiles.${k}`);
  for (const f of facets) {
    if (facetFiles[f] === undefined) fail(`${where}.facets`, `facet ${f} has no question file (subagents.facetFiles.${f})`);
    if (facetDigests[f] === undefined) fail(`${where}.facets`, `facet ${f} has no digest-pinned question file (facets.digests.${f})`);
  }
  const ro = obj(o.roles, `${where}.roles`, ["explore", "implement", "review"]);
  const explore = obj(ro.explore, `${where}.roles.explore`, ["cap"]);
  obj(ro.implement, `${where}.roles.implement`, []);
  const review = obj(ro.review, `${where}.roles.review`, ["tier", "crossModel"]);
  if (review.tier !== "author_plus_one") fail(`${where}.roles.review.tier`, "must be author_plus_one (§v7.8.2)");
  if (o.noRaise !== true) fail(`${where}.noRaise`, "must be true (the no-raise rule is a day-one mitigation, §v7.8.1)");
  if (o.depthLimit !== 1) fail(`${where}.depthLimit`, "must be 1 (a child never spawns, §v7.8.4)");
  const ct = obj(o.costTable, `${where}.costTable`, ["revision", "basis", "meanUsdPerRun"]);
  if (ct.revision !== V7_COST_TABLE_REVISION) fail(`${where}.costTable.revision`, `must be ${V7_COST_TABLE_REVISION}`);
  const mr = record(ct.meanUsdPerRun, `${where}.costTable.meanUsdPerRun`);
  const meanUsdPerRun: Record<string, number> = {};
  for (const [k, v] of Object.entries(mr as Obj)) {
    if (!/^[a-z0-9._-]+$/.test(k)) fail(`${where}.costTable.meanUsdPerRun.${k}`, "must be a model line id");
    meanUsdPerRun[k] = num(v, `${where}.costTable.meanUsdPerRun.${k}`, 0, 10_000);
  }
  const cap = obj(o.caps, `${where}.caps`, ["perWaveUsd", "perTurnUsd", "perChildWallS", "maxChildWallS"]);
  const caps = { perWaveUsd: num(cap.perWaveUsd, `${where}.caps.perWaveUsd`, 0.01, 100_000), perTurnUsd: num(cap.perTurnUsd, `${where}.caps.perTurnUsd`, 0.01, 100_000),
    perChildWallS: int(cap.perChildWallS, `${where}.caps.perChildWallS`, 1, 86_400), maxChildWallS: int(cap.maxChildWallS, `${where}.caps.maxChildWallS`, 1, 86_400) };
  if (caps.perChildWallS > caps.maxChildWallS) fail(`${where}.caps.perChildWallS`, "must be ≤ caps.maxChildWallS");
  const g = obj(o.guards, `${where}.guards`, V7_GUARDS);
  const guards = Object.fromEntries(V7_GUARDS.map((k) => {
    const m = oneOf(g[k], V7_GUARD_MODES, `${where}.guards.${k}`);
    if (m === "block" && V7_GUARDS_NEVER_BLOCK.includes(k)) fail(`${where}.guards.${k}`, "has no block mode (§v7.8.4)");
    return [k, m];
  })) as Record<V7Guard, V7GuardMode>;
  const pd = obj(o.pinDetector, `${where}.pinDetector`, ["revision", "aliases"], ["jev"]);
  if (pd.revision !== V7_PIN_DETECTOR_REVISION) fail(`${where}.pinDetector.revision`, `must be ${V7_PIN_DETECTOR_REVISION}`);
  const pj = pd.jev === undefined ? null : obj(pd.jev, `${where}.pinDetector.jev`, ["revision", "file", "digest"]);
  if (pj !== null && pj.revision !== V7_PIN_DETECTOR_JEV_REVISION) fail(`${where}.pinDetector.jev.revision`, `must be ${V7_PIN_DETECTOR_JEV_REVISION}`);
  if (pj !== null && (typeof pj.digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(pj.digest))) fail(`${where}.pinDetector.jev.digest`, "must be sha256:<64 hex>");
  if (!Array.isArray(o.hintFiles)) fail(`${where}.hintFiles`, "not an array");
  const hintFiles = (o.hintFiles as unknown[]).map((x, i) => str(x, `${where}.hintFiles[${i}]`));
  if (new Set(hintFiles).size !== hintFiles.length) fail(`${where}.hintFiles`, "duplicate entries");
  return Object.freeze({
    authority: oneOf(o.authority, V7_AUTHORITIES, `${where}.authority`),
    defaultTier: oneOf(o.defaultTier, V7_TIERS, `${where}.defaultTier`),
    jevTierFloor, cheapCitations: subCitations === null ? null : Object.freeze(subCitations),
    jevConcurrency: int(o.jevConcurrency, `${where}.jevConcurrency`, 1, 64),
    // S6 review nit N4 (optional): the sub-agent Jev wave's own deadline; absent = params.v7.deadlineMs
    deadlineMs: o.deadlineMs === undefined ? null : int(o.deadlineMs, `${where}.deadlineMs`, 100, 30_000),
    facets: Object.freeze(facets), facetFiles: Object.freeze(facetFiles as Record<string, string>),
    roles: Object.freeze({ explore: Object.freeze({ cap: oneOf(explore.cap, V7_TIERS, `${where}.roles.explore.cap`) }), implement: Object.freeze({}),
      review: Object.freeze({ tier: "author_plus_one" as const, crossModel: bool(review.crossModel, `${where}.roles.review.crossModel`) }) }),
    effortFloor: oneOf(o.effortFloor, ["low", "medium", "high"] as const, `${where}.effortFloor`),
    noRaise: true as const,
    costTable: Object.freeze({ revision: V7_COST_TABLE_REVISION, basis: str(ct.basis, `${where}.costTable.basis`), meanUsdPerRun: Object.freeze(meanUsdPerRun) }),
    caps: Object.freeze(caps), guards: Object.freeze(guards), depthLimit: 1 as const,
    guidance: oneOf(o.guidance, ["on", "off"] as const, `${where}.guidance`),
    pinDetector: Object.freeze({ revision: V7_PIN_DETECTOR_REVISION, aliases: str(pd.aliases, `${where}.pinDetector.aliases`),
      jev: pj === null ? null : Object.freeze({ revision: V7_PIN_DETECTOR_JEV_REVISION, file: str(pj.file, `${where}.pinDetector.jev.file`), digest: pj.digest as string }) }),
    hintFiles: Object.freeze(hintFiles),
    shadow: (() => { try { return parseSubagentShadowParams(o.shadow, `${where}.shadow`); } catch (e) { return fail(`${where}.shadow`, (e as Error).message); } })(),
    // absent = the user's decision (2026-10-12): floor author, +1 only for an explicit critique (respect arms omit the key)
    review: o.review === undefined ? Object.freeze({ floor: "author" as const, explicitCritiquePlusOne: true }) : (() => {
      const r = obj(o.review, `${where}.review`, ["floor", "explicitCritiquePlusOne"]);
      return Object.freeze({ floor: oneOf(r.floor, V7_REVIEW_FLOORS, `${where}.review.floor`), explicitCritiquePlusOne: bool(r.explicitCritiquePlusOne, `${where}.review.explicitCritiquePlusOne`) });
    })(),
  });
}

/** §v7.15 parse constraints between keys of the section. */
function assertV7SectionConstraints(p: V7Params, where: string): void {
  const s = p.switches;
  if (p.coldRepick.enabled !== s.coldRepick) fail(`${where}.coldRepick.enabled`, "must equal switches.coldRepick");
  if (s.compactionRepick !== (p.compaction.turnStart === "repick")) fail(`${where}.switches.compactionRepick`, "must equal (compaction.turnStart === \"repick\")");
  if (p.compaction.midTask === "repick" && p.compaction.turnStart !== "repick") fail(`${where}.compaction.midTask`, "repick requires compaction.turnStart repick");
  if (!s.turnRouting) {
    if (s.coldRepick || s.compactionRepick) fail(`${where}.switches.turnRouting`, "coldRepick and compaction re-picks require turnRouting");
    if (p.compaction.midTask !== "shadow") fail(`${where}.compaction.midTask`, "requires switches.turnRouting");
    if (s.inheritedDefaultGuard) fail(`${where}.switches.inheritedDefaultGuard`, "requires switches.turnRouting (the guard targets the D2 pick)");
    if (s.turnReassess) fail(`${where}.switches.turnReassess`, "requires switches.turnRouting");
  }
  if (p.subagents?.roles.review.crossModel === true && parseActionSpec(p.tiers.subagent.strongCrossModel).modelId === parseActionSpec(p.tiers.subagent.strong).modelId) {
    fail(`${where}.tiers.subagent.strongCrossModel`, "must be a different model line from tiers.subagent.strong when subagents.roles.review.crossModel (cross-model review)");
  }
  if (s.subagentRouting !== (p.subagents !== null)) fail(`${where}.subagents`, s.subagentRouting ? "required by switches.subagentRouting" : "requires switches.subagentRouting");
  if (s.codingGateNoLadderStop && !s.codingGate) fail(`${where}.switches.codingGateNoLadderStop`, "requires switches.codingGate");
  if (s.codingGateHomeCreates && !s.codingGateNoLadderStop) fail(`${where}.switches.codingGateHomeCreates`, "requires switches.codingGateNoLadderStop");
  if (s.codingGateJev && !s.codingGate) fail(`${where}.switches.codingGateJev`, "requires switches.codingGate");
  if (s.turnReassessDown && !s.turnReassess) fail(`${where}.switches.turnReassessDown`, "requires switches.turnReassess");
  // v7 has no ladder (§v7.10): a coding gate that could stop or escalate through it is refused.
  if (s.codingGate && !s.codingGateNoLadderStop) fail(`${where}.switches.codingGate`, "requires switches.codingGateNoLadderStop (v7 has no ladder)");
  if (s.servingRefusalFallback && !s.servingFallback) fail(`${where}.switches.servingRefusalFallback`, "requires switches.servingFallback");
  if (s.allowCrossFamilyFallback && !s.servingFallback) fail(`${where}.switches.allowCrossFamilyFallback`, "requires switches.servingFallback");
  if (s.liveAB !== null) {
    if (!s.turnRouting) fail(`${where}.switches.liveAB`, "requires switches.turnRouting");
    if (s.shadowOnly) fail(`${where}.switches.liveAB`, "is refused with switches.shadowOnly (nothing is applied, so there is no control arm)");
  }
}

// ---------------------------------------------------------------- against the shared v4.1 sections

/** The parts of the v4.1 params a v7 section rides on (parse.ts passes the parsed sections). */
export interface V7BaseView {
  readonly switches: Readonly<Record<string, unknown>>;
  readonly sections: ReadonlySet<string>;
  /** params.pool actions with their gateway-card prices (null = no pool). */
  readonly pool: readonly { readonly action: string; readonly priceIn: number | null; readonly priceOut: number | null }[] | null;
  readonly servingAllowCrossFamily: boolean | null;
  readonly gateChecks: readonly string[];
  readonly table: unknown;
  readonly escalation: { readonly defaultTarget: { readonly kind: string }; readonly byClass: Readonly<Record<string, unknown>>; readonly atTargetPolicy?: unknown; readonly bounce?: unknown };
}

/** v4.1 switches of mechanisms v7 leaves behind (Appendix A): refused when true in a v7 arm. */
export const V7_LEFT_BEHIND_SWITCHES = ["jevGate", "jevRecognition", "table", "errorSignals", "errorSignalsContentAware", "jevStartTier", "jevTrajectory", "jevPrefinish",
  "jevObligationLedger", "gateJevReask", "jevDeescalate", "returnAfterEscalation", "jevStepFacts", "factPolicy", "faultLocator"] as const;
/** v4.1 sections v7 leaves behind (or that only a v6 arm reads). */
export const V7_LEFT_BEHIND_SECTIONS = ["v6", "swe", "gateReask", "deescalation", "stepFacts", "exploration", "perf"] as const;

export function assertV7Base(p: V7Params, base: V7BaseView, where = "params.v7"): void {
  for (const k of V7_LEFT_BEHIND_SECTIONS) if (base.sections.has(k)) fail(where, `params.${k} is not used by a v7 arm (left behind, §v7.10 / Appendix A)`);
  for (const k of V7_LEFT_BEHIND_SWITCHES) if (base.switches[k] === true) fail(where, `switches.${k} is not used by a v7 arm (left behind, §v7.10 / Appendix A)`);
  if (base.gateChecks.length > 0) fail(where, "params.gate.checks must be empty in a v7 arm (the coding gate is params.codingGate)");
  if (base.table !== null) fail(where, "params.table must be null in a v7 arm");
  const e = base.escalation;
  if (e.defaultTarget.kind !== "stop" || Object.keys(e.byClass).length > 0 || e.atTargetPolicy !== undefined || e.bounce !== undefined) {
    fail(where, "params.escalation must be the inert placeholder {defaultTarget: stop, byClass: {}} in a v7 arm (no ladder, §v7.10)");
  }
  const eq = (k: string, v7: boolean, v41: boolean) => { if (v7 !== v41) fail(`${where}.switches.${k}`, `${v7} disagrees with the shared section (${v41})`); };
  eq("codingGate", p.switches.codingGate, base.switches.codingGate === true && base.sections.has("codingGate"));
  eq("servingFallback", p.switches.servingFallback, base.switches.servingFallback === true);
  eq("servingRefusalFallback", p.switches.servingRefusalFallback, base.switches.servingRefusalFallback === true);
  eq("shadowOnly", p.switches.shadowOnly, base.switches.shadowOnly === true);
  if (p.switches.servingFallback) eq("allowCrossFamilyFallback", p.switches.allowCrossFamilyFallback, base.servingAllowCrossFamily === true);
  if (base.pool === null) fail(where, "requires params.pool (tier actions are pool members)");
  const pool = new Set(base.pool!.map((e) => e.action));
  const inPool = (a: string, w: string) => { if (!pool.has(a)) fail(`${where}.${w}`, `${a} is not a params.pool action`); };
  for (const [k, a] of Object.entries(p.tiers.main)) if (k !== "alternates") inPool(a as string, `tiers.main.${k}`);
  for (const [k, a] of Object.entries(p.tiers.main.alternates)) inPool(a as string, `tiers.main.alternates.${k}`);
  for (const [k, a] of Object.entries(p.tiers.subagent)) if (k !== "alternates") inPool(a as string, `tiers.subagent.${k}`);
  for (const [k, a] of Object.entries(p.tiers.subagent.alternates)) inPool(a as string, `tiers.subagent.alternates.${k}`);
  inPool(p.simpleQuestionAction, "simpleQuestionAction");
  for (const r of v7EffortLadderActions(p)) inPool(r.action, r.key);
  const lab = p.switches.liveAB;
  if (lab !== null) {
    inPool(lab.control.action, "switches.liveAB.control.action");
    lab.random2.forEach((a, i) => inPool(a, `switches.liveAB.random2[${i}]`));
  }
  assertV7TierOrderOnCard(p, new Map(base.pool!.map((e) => [e.action, e] as const)), where);
  const sub = p.subagents;
  if (sub !== null && V7_COST_GUARDS.some((g) => sub.guards[g] === "block")) {
    const lines = new Set([...pool].map((a) => parseActionSpec(a).modelId));
    const missing = [...lines].filter((m) => sub.costTable.meanUsdPerRun[m] === undefined);
    if (missing.length > 0) fail(`${where}.subagents.costTable`, `a cap guard in block mode needs a price for every pool model line; missing ${missing.join(", ")}`);
  }
}

// ---------------------------------------------------------------- tier order

type TierTable = { readonly lower: readonly (readonly [string, string])[]; readonly upper: readonly (readonly [string, string])[] }[];
/** Adjacent tier pairs (lower candidates, upper candidates) of the main and sub-agent tables, alternates included. */
function tierPairs(p: V7Params): TierTable {
  const m = p.tiers.main, s = p.tiers.subagent;
  const c = (prefix: string, k: string, a: string) => [`${prefix}.${k}`, a] as const;
  const alts = (prefix: string, t: Readonly<Record<string, string>>, ks: readonly string[]) => ks.filter((k) => t[k] !== undefined).map((k) => c(`${prefix}.alternates`, k, t[k]!));
  // Effort-ladder rungs (§v7.5.3) belong to their tier: every rung is ordered against the neighbouring tiers too.
  const lad = v7EffortLadderActions(p);
  const rungs = (scope: "main" | "subagent", ks: readonly string[]) => lad.filter((r) => ks.some((k) => r.key === `effort.ladders.${scope}.${k}`)).map((r) => [`${r.key}@${r.action.slice(r.action.indexOf("@") + 1)}`, r.action] as const);
  return [
    { lower: [c("tiers.main", "cheap", m.cheap), ...alts("tiers.main", m.alternates, ["cheap"]), ...rungs("main", ["cheap"])],
      upper: [c("tiers.main", "balanced", m.balanced), ...alts("tiers.main", m.alternates, ["balanced"]), ...rungs("main", ["balanced"])] },
    { lower: [c("tiers.main", "balanced", m.balanced), ...alts("tiers.main", m.alternates, ["balanced"]), ...rungs("main", ["balanced"])],
      upper: [c("tiers.main", "strong", m.strong), ...alts("tiers.main", m.alternates, ["strong"]), ...rungs("main", ["strong"])] },
    { lower: [c("tiers.subagent", "cheap", s.cheap), c("tiers.subagent", "cheapWriter", s.cheapWriter), ...alts("tiers.subagent", s.alternates, ["cheap", "cheapWriter"]), ...rungs("subagent", ["cheap", "cheapWriter"])],
      upper: [c("tiers.subagent", "balanced", s.balanced), ...alts("tiers.subagent", s.alternates, ["balanced"]), ...rungs("subagent", ["balanced"])] },
    { lower: [c("tiers.subagent", "balanced", s.balanced), ...alts("tiers.subagent", s.alternates, ["balanced"]), ...rungs("subagent", ["balanced"])],
      upper: [c("tiers.subagent", "strong", s.strong), c("tiers.subagent", "strongCrossModel", s.strongCrossModel), ...alts("tiers.subagent", s.alternates, ["strong", "strongCrossModel"]), ...rungs("subagent", ["strong", "strongCrossModel"])] },
  ];
}

/**
 * cheap ≤ balanced ≤ strong on the gateway card (pool prices): a lower-tier action is not costlier than every upper-tier
 * action — input and output price ≤, and on the same model line effort rank ≤. An unknown price fails closed.
 */
export function assertV7TierOrderOnCard(p: V7Params, prices: ReadonlyMap<string, { readonly priceIn: number | null; readonly priceOut: number | null }>, where = "params.v7"): void {
  const costlier = (a: string, b: string): boolean => {
    const pa = prices.get(a), pb = prices.get(b);
    if (pa?.priceIn == null || pa.priceOut == null || pb?.priceIn == null || pb.priceOut == null) return true;
    if (pa.priceIn > pb.priceIn || pa.priceOut > pb.priceOut) return true;
    const x = parseActionSpec(a), y = parseActionSpec(b);
    return x.providerId === y.providerId && x.modelId === y.modelId && EFFORT_LEVELS.indexOf(x.effort) > EFFORT_LEVELS.indexOf(y.effort);
  };
  for (const { lower, upper } of tierPairs(p)) {
    for (const [lk, la] of lower) for (const [uk, ua] of upper) {
      if (costlier(la, ua)) fail(`${where}.${lk}`, `${la} is costlier than ${uk} ${ua} (tiers must be ordered cheap ≤ balanced ≤ strong on the card; unknown price = refused)`);
    }
  }
}

/** cheap ≤ balanced ≤ strong by tierOfAction (§v7.3); checked where the tierOfAction file is loaded (build, install). */
export function assertV7TierOrderByTierOfAction(p: V7Params, t: TierOfActionTable, where = "params.v7"): void {
  const rank = (a: string): number => { const x = t.entries[a]; if (x === undefined) fail(where, `${a} has no tierOfAction entry`); return V7_TIERS.indexOf(x!); };
  for (const { lower, upper } of tierPairs(p)) {
    for (const [lk, la] of lower) for (const [uk, ua] of upper) {
      if (rank(la) > rank(ua)) fail(`${where}.${lk}`, `${la} (${t.entries[la]}) is above ${uk} ${ua} (${t.entries[ua]}) by tierOfAction`);
    }
  }
}

// ---------------------------------------------------------------- tierOfAction file

export interface TierOfActionTable { readonly entries: Readonly<Record<string, V7Tier>> }

/** Fail-closed parser of the tierOfAction file; its digest (canonical JSON, `digest` key removed) must equal the params pin. */
export function parseTierOfActionTable(raw: unknown, pin: string, collapse: EffortCollapseParams, poolActions: readonly string[]): TierOfActionTable {
  const where = "tierOfAction";
  const o = obj(raw, where, ["schema", "revision", "source", "rules", "entries"], ["digest"]);
  if (o.schema !== V7_TIER_OF_ACTION_SCHEMA) fail(`${where}.schema`, `must be ${V7_TIER_OF_ACTION_SCHEMA}`);
  if (o.revision !== V7_TIER_OF_ACTION_REVISION) fail(`${where}.revision`, `must be ${V7_TIER_OF_ACTION_REVISION}`);
  const d = tierOfActionDigest(raw);
  if (d !== pin) fail(`${where}.digest`, `file ${d} != params pin ${pin}`);
  const e = record(o.entries, `${where}.entries`);
  const entries: Record<string, V7Tier> = {};
  for (const [k, v] of Object.entries(e)) {
    let a: ExactAction;
    try { a = parseActionSpec(k); } catch (err) { return fail(`${where}.entries.${k}`, (err as Error).message); }
    if (!["exowatt", "exowatt-1m"].includes(a.providerId)) fail(`${where}.entries.${k}`, "provider must be exowatt or exowatt-1m");
    if (!(EFFORT_LEVELS as readonly string[]).includes(a.effort)) fail(`${where}.entries.${k}`, "unknown effort");
    entries[formatActionSpec(a)] = oneOf(v, V7_TIERS, `${where}.entries.${k}`);
  }
  if (Object.keys(entries).length === 0) fail(`${where}.entries`, "must not be empty");
  // Rungs of an effort-collapsed model are one served action: they map to the canonical rung's tier.
  for (const g of collapse.groups) {
    for (const prov of ["exowatt", "exowatt-1m"]) {
      const canon = entries[`${prov}/${g.modelId}@${g.canonical}`];
      for (const eff of g.efforts) {
        const t = entries[`${prov}/${g.modelId}@${eff}`];
        if (t !== undefined && canon !== undefined && t !== canon) fail(`${where}.entries.${prov}/${g.modelId}@${eff}`, `effort-collapsed with @${g.canonical} (${canon}); got ${t}`);
      }
    }
  }
  for (const a of poolActions) if (entries[a] === undefined) fail(`${where}.entries`, `pool action ${a} has no tier`);
  return Object.freeze({ entries: Object.freeze(entries) });
}

export function tierOfActionDigest(raw: unknown): string {
  const { digest: _d, ...rest } = raw as Obj;
  return digestOf(rest);
}

// ---------------------------------------------------------------- rollback

export type V7RollbackDecision =
  | { readonly kind: "none" }
  | { readonly kind: "invalid_env"; readonly value: string }
  | { readonly kind: "rollback"; readonly target: (typeof V7_ROLLBACK_TARGETS)["live" | "shadow"]; readonly fromArmId: string | null; readonly fromDigest: string | null; readonly shadow: boolean };

/**
 * `PHI_ROUTER_V7=off` with a v7 arm → roll back to the pinned router:v6-next params (a shadow v7 arm → router:v6-next-shadow).
 * Unset or empty → none; any other value → invalid_env (ignored, said out loud); a non-v7 arm → none.
 */
export function resolveV7Rollback(rawParams: unknown, env: Readonly<Record<string, string | undefined>>, opts: { readonly shadowFlag?: boolean } = {}): V7RollbackDecision {
  const p = (rawParams as { routerV41?: { params?: { armId?: unknown; digest?: unknown; v7?: { switches?: { shadowOnly?: unknown } }; switches?: { shadowOnly?: unknown } } } } | null)?.routerV41?.params;
  if (p === undefined || p === null || p.v7 === undefined) return { kind: "none" };
  const v = env[V7_ROLLBACK_ENV];
  if (v === undefined || v === "") return { kind: "none" };
  if (v !== "off") return { kind: "invalid_env", value: v.slice(0, 40) };
  // Decided before the rollback: either shadow switch, or the --router-shadow-only flag, keeps the rolled-back router in shadow.
  const shadow = p.switches?.shadowOnly === true || p.v7?.switches?.shadowOnly === true || opts.shadowFlag === true;
  return { kind: "rollback", target: shadow ? V7_ROLLBACK_TARGETS.shadow : V7_ROLLBACK_TARGETS.live, shadow,
    fromArmId: typeof p.armId === "string" ? p.armId : null, fromDigest: typeof (rawParams as { digest?: unknown }).digest === "string" ? (rawParams as { digest: string }).digest : null };
}
