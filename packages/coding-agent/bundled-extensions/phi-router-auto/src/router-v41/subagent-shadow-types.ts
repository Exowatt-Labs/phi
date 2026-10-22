/**
 * Sub-agent shadow routing (params.v6.subagentShadow; docs/spec/router-v6.md §v6.10.5): the additive params section, the
 * closed code sets and the fail-closed shape check of the `subagent_shadow` control row, shared by the builder
 * (subagent-shadow.ts), v6.ts (params) and the decision-log parser (parse.ts). No imports.
 */

export const SUBAGENT_SHADOW_REVISION = "subagent-shadow/v1" as const;
export const SUBAGENT_SHADOW_SCHEMA = "router_v6_subagent_shadow/v1" as const;
/** Control code of the decision-log row (detail = the record). */
export const SUBAGENT_SHADOW_CONTROL = "subagent_shadow" as const;
/** Control code of the row naming shadow work still in flight when the session_shutdown drain gave up (detail: counts only). */
export const SUBAGENT_SHADOW_ABANDONED_CONTROL = "subagent_shadow_abandoned" as const;

/**
 * params.v6.subagentShadow. `jev`: type the brief with Jev (the request-start recognition questions, real-session egress
 * guard) when switches.jevTaskType is on and a client exists; otherwise deterministic signals. Requires
 * switches.subagentRouting (whose proposal, child accounting and parent-ladder exclusions it reuses) and wideTypes.
 */
export interface SubagentShadowParams { readonly revision: typeof SUBAGENT_SHADOW_REVISION; readonly jev: boolean }

export function parseSubagentShadowParams(raw: unknown, where = "params.v6.subagentShadow"): SubagentShadowParams {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new TypeError(`${where}: must be an object`);
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) if (k !== "revision" && k !== "jev") throw new TypeError(`${where}: unknown key ${JSON.stringify(k)}`);
  if (o.revision !== SUBAGENT_SHADOW_REVISION) throw new TypeError(`${where}.revision: must be ${SUBAGENT_SHADOW_REVISION}`);
  if (typeof o.jev !== "boolean") throw new TypeError(`${where}.jev: must be a boolean`);
  return Object.freeze({ revision: SUBAGENT_SHADOW_REVISION, jev: o.jev });
}
export const subagentShadowParamsJson = (p: SubagentShadowParams): Record<string, unknown> => ({ revision: p.revision, jev: p.jev });

/** Where the skill's (actually requested) pick comes from. `inherit_parent`: no model and no named agent → the parent's current model. */
export const SUBAGENT_SKILL_SOURCES = ["explicit_model", "agent_model", "agent_model_unknown", "inherit_parent"] as const;
export type SubagentSkillSource = (typeof SUBAGENT_SKILL_SOURCES)[number];
export const SUBAGENT_RECOGNITION = ["signals", "jev"] as const;
/** `benchmark_cell`: a labelled / benchmark session; a brief is never sent to Jev as real-session content there. */
export const SUBAGENT_JEV_STATUSES = ["not_configured", "off", "benchmark_cell", "unavailable", "refused", "asked"] as const;
export type SubagentJevStatus = (typeof SUBAGENT_JEV_STATUSES)[number];
export const SUBAGENT_RELATIONS = ["same", "router_higher", "router_lower", "unknown"] as const;
export type SubagentRelation = (typeof SUBAGENT_RELATIONS)[number];
export const SUBAGENT_MODES = ["single", "parallel", "chain"] as const;

/** Text-free brief features (counts and flags only; no substring of the brief). */
export interface SubagentBriefFeatures {
  readonly chars: number; readonly lines: number; readonly estTokens: number; readonly codeBlocks: number; readonly pathTokens: number;
  readonly urls: number; readonly bulletLines: number; readonly hasErrorTrace: boolean;
  readonly traits: Readonly<Record<string, { readonly value: boolean | null; readonly source: string }>>;
}

/** A pick as identities; null = unknown (never filled from config). */
export interface SubagentPick { readonly spec: string | null; readonly providerId: string | null; readonly modelId: string | null; readonly effort: string | null; readonly tier: string | null }

export interface SubagentShadowDetail {
  readonly schema: typeof SUBAGENT_SHADOW_SCHEMA;
  readonly revision: typeof SUBAGENT_SHADOW_REVISION;
  /** Always false: the shadow never changes the sub-agent's model. */
  readonly applied: false;
  readonly parent: { readonly routerSessionKey: string; readonly phiSessionId: string | null; readonly requestKey: string; readonly parentAction: string | null };
  readonly child: { readonly toolCallId: string; readonly index: number; readonly mode: (typeof SUBAGENT_MODES)[number]; readonly childKey: string; readonly agentNamed: boolean };
  readonly skill: SubagentPick & { readonly source: SubagentSkillSource };
  readonly router: SubagentPick & {
    readonly startKey: string; readonly via: string; readonly type: string | null; readonly domain: string | null;
    readonly recognition: (typeof SUBAGENT_RECOGNITION)[number]; readonly signalsVia: string; readonly reason: string;
  };
  readonly agreement: { readonly exact: boolean | null; readonly sameModel: boolean | null; readonly effort: SubagentRelation; readonly tier: SubagentRelation };
  readonly features: SubagentBriefFeatures;
  /** costUsd: the known-cost calls' sum (never nulled by an unknown one); unknownCostCalls: calls whose cost is unknown. The calls themselves ride the row (`jevCalls`). */
  readonly jev: { readonly status: SubagentJevStatus; readonly calls: number; readonly outcomes: readonly string[]; readonly costUsd: number; readonly unknownCostCalls: number; readonly latencyMs: number | null };
  /** User control in force (pin / router off), or null; recorded only (the shadow applies nothing either way). */
  readonly control: string | null;
  readonly computeMs: number;
}

type Obj = Record<string, unknown>;
export interface SubagentShadowShapeError { readonly where: string; readonly why: string }
class ShapeError extends Error {
  readonly where: string;
  readonly why: string;
  constructor(where: string, why: string) { super(`${where}: ${why}`); this.where = where; this.why = why; }
}
const fail = (where: string, why: string): never => { throw new ShapeError(where, why); };
function obj(v: unknown, w: string, keys: readonly string[]): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) fail(w, "must be an object");
  const o = v as Obj;
  for (const k of keys) if (!Object.hasOwn(o, k)) fail(w, `missing ${k}`);
  for (const k of Object.keys(o)) if (!keys.includes(k)) fail(w, `unknown key ${JSON.stringify(k)}`);
  return o;
}
const int = (v: unknown, w: string): number => (Number.isInteger(v) && (v as number) >= 0 ? (v as number) : fail(w, "must be an integer ≥ 0"));
const num = (v: unknown, w: string): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fail(w, "must be a finite number ≥ 0"));
const numOrNull = (v: unknown, w: string): number | null => (v === null ? null : num(v, w));
const bool = (v: unknown, w: string): boolean => (typeof v === "boolean" ? v : fail(w, "must be a boolean"));
const boolOrNull = (v: unknown, w: string): boolean | null => (v === null ? null : bool(v, w));
const oneOf = <T extends string>(v: unknown, xs: readonly T[], w: string): T => ((xs as readonly unknown[]).includes(v) ? (v as T) : fail(w, `must be one of ${xs.join(",")}`));
/** Identifier-like strings only (ids, keys, model specs, codes): no whitespace, bounded, so no brief text can ride in them. */
const ID = /^[^\s]{1,200}$/;
const id = (v: unknown, w: string): string => (typeof v === "string" && ID.test(v) ? v : fail(w, "must be an identifier (no whitespace, ≤ 200 chars)"));
const idOrNull = (v: unknown, w: string): string | null => (v === null ? null : id(v, w));
/** Short structured text (reasons built from codes and ids by the builder), ≤ 300 chars. */
const code = (v: unknown, w: string): string => (typeof v === "string" && v !== "" && v.length <= 300 ? v : fail(w, "must be a non-empty string ≤ 300 chars"));

const PICK = ["spec", "providerId", "modelId", "effort", "tier"] as const;
function pick(v: Obj, w: string): void {
  idOrNull(v.spec, `${w}.spec`); idOrNull(v.providerId, `${w}.providerId`); idOrNull(v.modelId, `${w}.modelId`);
  idOrNull(v.effort, `${w}.effort`); idOrNull(v.tier, `${w}.tier`);
}

/** Fail-closed shape check of a subagent_shadow detail (unknown keys, codes outside the closed sets, text-like ids refused). Null when valid. */
export function subagentShadowShapeError(raw: unknown, where = "record.detail"): SubagentShadowShapeError | null {
  try {
    const o = obj(raw, where, ["schema", "revision", "applied", "parent", "child", "skill", "router", "agreement", "features", "jev", "control", "computeMs"]);
    if (o.schema !== SUBAGENT_SHADOW_SCHEMA) fail(`${where}.schema`, `must be ${SUBAGENT_SHADOW_SCHEMA}`);
    if (o.revision !== SUBAGENT_SHADOW_REVISION) fail(`${where}.revision`, `must be ${SUBAGENT_SHADOW_REVISION}`);
    if (o.applied !== false) fail(`${where}.applied`, "must be false (shadow never applies)");
    const p = obj(o.parent, `${where}.parent`, ["routerSessionKey", "phiSessionId", "requestKey", "parentAction"]);
    id(p.routerSessionKey, `${where}.parent.routerSessionKey`); idOrNull(p.phiSessionId, `${where}.parent.phiSessionId`);
    id(p.requestKey, `${where}.parent.requestKey`); idOrNull(p.parentAction, `${where}.parent.parentAction`);
    const c = obj(o.child, `${where}.child`, ["toolCallId", "index", "mode", "childKey", "agentNamed"]);
    id(c.toolCallId, `${where}.child.toolCallId`); int(c.index, `${where}.child.index`); oneOf(c.mode, SUBAGENT_MODES, `${where}.child.mode`);
    if (c.childKey !== `${c.toolCallId as string}#${c.index as number}`) fail(`${where}.child.childKey`, "must be <toolCallId>#<index>");
    bool(c.agentNamed, `${where}.child.agentNamed`);
    const s = obj(o.skill, `${where}.skill`, [...PICK, "source"]);
    pick(s, `${where}.skill`); oneOf(s.source, SUBAGENT_SKILL_SOURCES, `${where}.skill.source`);
    const r = obj(o.router, `${where}.router`, [...PICK, "startKey", "via", "type", "domain", "recognition", "signalsVia", "reason"]);
    pick(r, `${where}.router`);
    if (r.spec === null || r.providerId === null || r.modelId === null || r.effort === null) fail(`${where}.router`, "the router pick is always a full action");
    id(r.startKey, `${where}.router.startKey`); id(r.via, `${where}.router.via`); idOrNull(r.type, `${where}.router.type`); idOrNull(r.domain, `${where}.router.domain`);
    oneOf(r.recognition, SUBAGENT_RECOGNITION, `${where}.router.recognition`); id(r.signalsVia, `${where}.router.signalsVia`); code(r.reason, `${where}.router.reason`);
    const a = obj(o.agreement, `${where}.agreement`, ["exact", "sameModel", "effort", "tier"]);
    boolOrNull(a.exact, `${where}.agreement.exact`); boolOrNull(a.sameModel, `${where}.agreement.sameModel`);
    oneOf(a.effort, SUBAGENT_RELATIONS, `${where}.agreement.effort`); oneOf(a.tier, SUBAGENT_RELATIONS, `${where}.agreement.tier`);
    const f = obj(o.features, `${where}.features`, ["chars", "lines", "estTokens", "codeBlocks", "pathTokens", "urls", "bulletLines", "hasErrorTrace", "traits"]);
    for (const k of ["chars", "lines", "estTokens", "codeBlocks", "pathTokens", "urls", "bulletLines"]) int(f[k], `${where}.features.${k}`);
    bool(f.hasErrorTrace, `${where}.features.hasErrorTrace`);
    if (typeof f.traits !== "object" || f.traits === null || Array.isArray(f.traits)) fail(`${where}.features.traits`, "must be an object");
    for (const [k, v] of Object.entries(f.traits as Obj)) {
      id(k, `${where}.features.traits key`);
      const t = obj(v, `${where}.features.traits.${k}`, ["value", "source"]);
      boolOrNull(t.value, `${where}.features.traits.${k}.value`); id(t.source, `${where}.features.traits.${k}.source`);
    }
    const j = obj(o.jev, `${where}.jev`, ["status", "calls", "outcomes", "costUsd", "unknownCostCalls", "latencyMs"]);
    oneOf(j.status, SUBAGENT_JEV_STATUSES, `${where}.jev.status`); int(j.calls, `${where}.jev.calls`);
    if (!Array.isArray(j.outcomes) || j.outcomes.length !== j.calls) fail(`${where}.jev.outcomes`, "must list one outcome per call");
    (j.outcomes as unknown[]).forEach((x, i) => id(x, `${where}.jev.outcomes[${i}]`));
    num(j.costUsd, `${where}.jev.costUsd`); int(j.unknownCostCalls, `${where}.jev.unknownCostCalls`); numOrNull(j.latencyMs, `${where}.jev.latencyMs`);
    if ((j.unknownCostCalls as number) > (j.calls as number)) fail(`${where}.jev.unknownCostCalls`, "cannot exceed calls");
    idOrNull(o.control, `${where}.control`);
    num(o.computeMs, `${where}.computeMs`);
    return null;
  } catch (error) {
    if (error instanceof ShapeError) return { where: error.where, why: error.why };
    throw error;
  }
}

/** Fields the sub-agent shadow adds to a `subagent_result` detail (all or none). */
export const SUBAGENT_RESULT_SHADOW_KEYS = ["childKey", "briefIndex", "usage", "cardUsd", "cardTier", "cardModel"] as const;

/** Fail-closed check of the shadow fields on a subagent_result detail; null when valid or when none is present. */
export function subagentResultShadowFieldsError(raw: unknown, where = "record.detail"): SubagentShadowShapeError | null {
  try {
    if (typeof raw !== "object" || raw === null) return null;
    const o = raw as Obj;
    const present = SUBAGENT_RESULT_SHADOW_KEYS.filter((k) => Object.hasOwn(o, k));
    if (present.length === 0) return null;
    if (present.length !== SUBAGENT_RESULT_SHADOW_KEYS.length) fail(where, `shadow fields come together (${SUBAGENT_RESULT_SHADOW_KEYS.join(", ")})`);
    if (o.childKey !== null && !(typeof o.childKey === "string" && /^[^\s#]{1,200}#\d+$/.test(o.childKey))) fail(`${where}.childKey`, "must be <toolCallId>#<index> or null");
    if (o.briefIndex !== null) int(o.briefIndex, `${where}.briefIndex`);
    if ((o.childKey === null) !== (o.briefIndex === null) || (o.childKey !== null && !(o.childKey as string).endsWith(`#${o.briefIndex as number}`))) fail(`${where}.briefIndex`, "must match childKey");
    if (o.usage !== null) {
      const u = obj(o.usage, `${where}.usage`, ["input", "output", "cacheRead", "cacheWrite", "turns"]);
      for (const k of ["input", "output", "cacheRead", "cacheWrite"]) num(u[k], `${where}.usage.${k}`);
      if (u.turns !== null) int(u.turns, `${where}.usage.turns`);
    }
    numOrNull(o.cardUsd, `${where}.cardUsd`);
    if (o.cardTier !== null) oneOf(o.cardTier, ["request_wide", "short"] as const, `${where}.cardTier`);
    if ((o.cardUsd === null) !== (o.cardTier === null)) fail(`${where}.cardTier`, "present exactly when cardUsd is");
    idOrNull(o.cardModel, `${where}.cardModel`);
    return null;
  } catch (error) {
    if (error instanceof ShapeError) return { where: error.where, why: error.why };
    throw error;
  }
}

/** Shape of a subagent_shadow_abandoned detail: in-flight spawns, drain bound, Jev calls whose cost was counted unknown. */
export function subagentShadowAbandonedShapeError(raw: unknown, where = "record.detail"): SubagentShadowShapeError | null {
  try {
    const o = obj(raw, where, ["schema", "inFlight", "drainMs", "unknownCostJevCalls"]);
    if (o.schema !== SUBAGENT_SHADOW_SCHEMA) fail(`${where}.schema`, `must be ${SUBAGENT_SHADOW_SCHEMA}`);
    if ((int(o.inFlight, `${where}.inFlight`)) < 1) fail(`${where}.inFlight`, "must be ≥ 1");
    int(o.drainMs, `${where}.drainMs`); int(o.unknownCostJevCalls, `${where}.unknownCostJevCalls`);
    return null;
  } catch (error) {
    if (error instanceof ShapeError) return { where: error.where, why: error.why };
    throw error;
  }
}
