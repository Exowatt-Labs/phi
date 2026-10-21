/**
 * Closed code sets and the fail-closed shape check of the router v6 cold-point shadow record (coldpoint-shadow.ts), shared
 * by the builder and the decision-log parser (parse.ts: control rows `coldpoint_shadow`). No imports.
 */

export const COLDPOINT_SHADOW_SCHEMA = "router_v6_coldpoint_shadow/v1" as const;
/** Control code of the decision-log row that carries the record (detail = the record). */
export const COLDPOINT_SHADOW_CONTROL = "coldpoint_shadow" as const;
/** Control code of the minimal row written instead of a record that failed its own shape check (detail: schema + reason). */
export const COLDPOINT_SHADOW_INVALID_CONTROL = "coldpoint_shadow_invalid" as const;
/**
 * Record kinds. Full records (projection): new_task, followup_after_ttl, followup_idle_unknown (a follow-up whose current
 * model has no prior call in this process: idle age unknown, not a TTL cold point), subagent_spawn. Boundaries without a
 * projection: warm (follow-up inside the TTL), router_off (a user turn while the router is off), session_end.
 * Whether a full record is a cold point is decided by the report (a new task inside the TTL on the same model is warm).
 */
export const COLDPOINT_KINDS = ["followup_after_ttl", "followup_idle_unknown", "new_task", "subagent_spawn", "warm", "router_off", "session_end"] as const;
export type ColdpointKind = (typeof COLDPOINT_KINDS)[number];
export const COLDPOINT_FULL_KINDS = ["followup_after_ttl", "followup_idle_unknown", "new_task", "subagent_spawn"] as const;
export const COLDPOINT_CACHE_STATES = ["expired", "warm", "no_prior_call", "child_cold"] as const;
export const COLDPOINT_DELTAP_LABELS = ["deltap_underpowered", "deltap_measured", "unknown"] as const;
export const COLDPOINT_TIE_BAND_POINTS = 3;

type Obj = Record<string, unknown>;
export interface ColdpointShapeError { readonly where: string; readonly why: string }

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
const num = (v: unknown, w: string, min = 0): number => (typeof v === "number" && Number.isFinite(v) && v >= min ? v : fail(w, `must be a finite number ≥ ${min}`));
const numOrNull = (v: unknown, w: string, min = 0): number | null => (v === null ? null : num(v, w, min));
const anyNumOrNull = (v: unknown, w: string): number | null => (v === null ? null : typeof v === "number" && Number.isFinite(v) ? v : fail(w, "must be a finite number or null"));
const str = (v: unknown, w: string): string => (typeof v === "string" && v !== "" && v.length <= 600 ? v : fail(w, "must be a non-empty string (≤ 600 chars)"));
const strOrNull = (v: unknown, w: string): string | null => (v === null ? null : str(v, w));
const bool = (v: unknown, w: string): boolean => (typeof v === "boolean" ? v : fail(w, "must be a boolean"));
const boolOrNull = (v: unknown, w: string): boolean | null => (v === null ? null : bool(v, w));
const oneOf = <T extends string>(v: unknown, xs: readonly T[], w: string): T => ((xs as readonly unknown[]).includes(v) ? (v as T) : fail(w, `must be one of ${xs.join(",")}`));
const SPEC = /^[^/\s@]+\/[^/@\s]+@[a-z]+$/;
const specOrNull = (v: unknown, w: string): string | null => (v === null ? null : typeof v === "string" && SPEC.test(v) ? v : fail(w, "must be provider/model@effort or null"));

const COMMON = ["schema", "kind", "childSession", "inChildProcess", "spend", "computeMs"] as const;
const COLD = [...COMMON, "idleMs", "ttlMs", "ttlSource", "family", "cacheState", "current", "startTable", "candidate", "projection", "deltaP", "windowFit", "subagent"] as const;

/**
 * Shape check of a coldpoint record (fail closed: unknown keys, codes outside the closed sets, a saving that does not equal
 * stay − candidate, or a ΔP used in the decision are refused). Returns null when valid.
 */
/** Shape check of a coldpoint_shadow_invalid detail: exactly the schema and a reason (≤ 300 chars). Returns null when valid. */
export function coldpointInvalidShapeError(raw: unknown, where = "record.detail"): ColdpointShapeError | null {
  try {
    const o = obj(raw, where, ["schema", "reason"]);
    if (o.schema !== COLDPOINT_SHADOW_SCHEMA) fail(`${where}.schema`, `must be ${COLDPOINT_SHADOW_SCHEMA}`);
    if (typeof o.reason !== "string" || o.reason === "" || o.reason.length > 300) fail(`${where}.reason`, "must be a non-empty string (≤ 300 chars)");
    return null;
  } catch (error) {
    if (error instanceof ShapeError) return { where: error.where, why: error.why };
    throw error;
  }
}

export function coldpointShadowShapeError(raw: unknown, where = "record.detail"): ColdpointShapeError | null {
  try {
    check(raw, where);
    return null;
  } catch (error) {
    if (error instanceof ShapeError) return { where: error.where, why: error.why };
    throw error;
  }
}

function check(raw: unknown, w: string): void {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) fail(w, "must be an object");
  const kind = oneOf((raw as Obj).kind, COLDPOINT_KINDS, `${w}.kind`);
  const o = obj(raw, w, kind === "warm" ? [...COMMON, "idleMs", "ttlMs", "ttlSource", "family", "current"] : kind === "session_end" || kind === "router_off" ? COMMON : COLD);
  if (o.schema !== COLDPOINT_SHADOW_SCHEMA) fail(`${w}.schema`, `must be ${COLDPOINT_SHADOW_SCHEMA}`);
  bool(o.childSession, `${w}.childSession`);
  bool(o.inChildProcess, `${w}.inChildProcess`);
  const sp = obj(o.spend, `${w}.spend`, ["sessionUsdAt", "unknownCostCallsAt", "cardUsdAt", "cardUnknownAt", "childCardUsdAt", "callsAt",
    "childUnknownAt", "childUnknownPhiUsdAt", "childUnknownNoPhiAt", "childTierApproxAt"]);
  numOrNull(sp.sessionUsdAt, `${w}.spend.sessionUsdAt`);
  numOrNull(sp.unknownCostCallsAt, `${w}.spend.unknownCostCallsAt`);
  for (const k of ["cardUsdAt", "cardUnknownAt", "childCardUsdAt", "callsAt", "childUnknownAt", "childUnknownPhiUsdAt", "childUnknownNoPhiAt", "childTierApproxAt"]) num(sp[k], `${w}.spend.${k}`);
  num(o.computeMs, `${w}.computeMs`);
  if (kind === "session_end" || kind === "router_off") return;
  numOrNull(o.idleMs, `${w}.idleMs`);
  num(o.ttlMs, `${w}.ttlMs`, 1);
  str(o.ttlSource, `${w}.ttlSource`);
  strOrNull(o.family, `${w}.family`);
  specOrNull(o.current, `${w}.current`);
  if (kind === "warm") return;
  oneOf(o.cacheState, COLDPOINT_CACHE_STATES, `${w}.cacheState`);
  const st = obj(o.startTable, `${w}.startTable`, ["action", "taskType", "source"]);
  specOrNull(st.action, `${w}.startTable.action`);
  strOrNull(st.taskType, `${w}.startTable.taskType`);
  str(st.source, `${w}.startTable.source`);
  const c = obj(o.candidate, `${w}.candidate`, ["action", "bandPoints", "startQuality", "band", "cheapestBy", "why"]);
  specOrNull(c.action, `${w}.candidate.action`);
  if (c.bandPoints !== COLDPOINT_TIE_BAND_POINTS) fail(`${w}.candidate.bandPoints`, `must be ${COLDPOINT_TIE_BAND_POINTS}`);
  numOrNull(c.startQuality, `${w}.candidate.startQuality`);
  if (!Array.isArray(c.band) || c.band.length > 40) fail(`${w}.candidate.band`, "must be an array (≤ 40)");
  (c.band as unknown[]).forEach((b, i) => specOrNull(b, `${w}.candidate.band[${i}]`) ?? fail(`${w}.candidate.band[${i}]`, "must not be null"));
  str(c.cheapestBy, `${w}.candidate.cheapestBy`);
  str(c.why, `${w}.candidate.why`);
  if (c.action !== null && !(c.band as unknown[]).includes(c.action)) fail(`${w}.candidate.action`, "must be a member of the band");
  const p = obj(o.projection, `${w}.projection`, ["calls", "context", "stay", "candidate", "savingUsd", "outputTokensSource", "priceSource"]);
  const calls = obj(p.calls, `${w}.projection.calls`, ["value", "source"]);
  numOrNull(calls.value, `${w}.projection.calls.value`);
  str(calls.source, `${w}.projection.calls.source`);
  const cx = obj(p.context, `${w}.projection.context`, ["tokens", "unitModel", "estimate", "stayTokens", "candidateTokens", "why"]);
  bool(cx.estimate, `${w}.projection.context.estimate`);
  numOrNull(cx.tokens, `${w}.projection.context.tokens`);
  strOrNull(cx.unitModel, `${w}.projection.context.unitModel`);
  numOrNull(cx.stayTokens, `${w}.projection.context.stayTokens`);
  numOrNull(cx.candidateTokens, `${w}.projection.context.candidateTokens`);
  str(cx.why, `${w}.projection.context.why`);
  const side = (v: unknown, ww: string): number | null => {
    const s = obj(v, ww, ["usd", "warm", "tier", "outputTokensPerCall", "fixedUsd", "perCallUsd"]);
    bool(s.warm, `${ww}.warm`);
    numOrNull(s.fixedUsd, `${ww}.fixedUsd`);
    numOrNull(s.perCallUsd, `${ww}.perCallUsd`);
    if (s.tier !== null) oneOf(s.tier, ["short", "long"] as const, `${ww}.tier`);
    numOrNull(s.outputTokensPerCall, `${ww}.outputTokensPerCall`);
    return numOrNull(s.usd, `${ww}.usd`);
  };
  const stay = side(p.stay, `${w}.projection.stay`);
  const cand = side(p.candidate, `${w}.projection.candidate`);
  const saving = anyNumOrNull(p.savingUsd, `${w}.projection.savingUsd`);
  if ((stay === null || cand === null) !== (saving === null)) fail(`${w}.projection.savingUsd`, "known iff both sides are known");
  if (saving !== null && Math.abs(saving - (stay! - cand!)) > 1e-9) fail(`${w}.projection.savingUsd`, "must equal stay − candidate");
  str(p.outputTokensSource, `${w}.projection.outputTokensSource`);
  str(p.priceSource, `${w}.projection.priceSource`);
  const d = obj(o.deltaP, `${w}.deltaP`, ["label", "point", "lo", "hi", "z", "cell", "counts", "usedInDecision"]);
  const label = oneOf(d.label, COLDPOINT_DELTAP_LABELS, `${w}.deltaP.label`);
  const ci = [anyNumOrNull(d.point, `${w}.deltaP.point`), anyNumOrNull(d.lo, `${w}.deltaP.lo`), anyNumOrNull(d.hi, `${w}.deltaP.hi`)];
  if ((label === "unknown") !== ci.every((x) => x === null) || ci.some((x) => x === null) !== ci.every((x) => x === null)) fail(`${w}.deltaP`, "point/lo/hi known iff the label is not unknown");
  numOrNull(d.z, `${w}.deltaP.z`);
  str(d.cell, `${w}.deltaP.cell`);
  strOrNull(d.counts, `${w}.deltaP.counts`);
  if (d.usedInDecision !== false) fail(`${w}.deltaP.usedInDecision`, "must be false (ΔP never decides here)");
  const f = obj(o.windowFit, `${w}.windowFit`, ["windowTokens", "marginTokens", "contextTokens", "fits", "why"]);
  numOrNull(f.windowTokens, `${w}.windowFit.windowTokens`);
  numOrNull(f.marginTokens, `${w}.windowFit.marginTokens`);
  numOrNull(f.contextTokens, `${w}.windowFit.contextTokens`);
  boolOrNull(f.fits, `${w}.windowFit.fits`);
  str(f.why, `${w}.windowFit.why`);
  if (kind === "subagent_spawn") {
    const s = obj(o.subagent, `${w}.subagent`, ["toolCallId", "index", "routed", "hold"]);
    str(s.toolCallId, `${w}.subagent.toolCallId`);
    num(s.index, `${w}.subagent.index`);
    bool(s.routed, `${w}.subagent.routed`);
    strOrNull(s.hold, `${w}.subagent.hold`);
  } else if (o.subagent !== null) fail(`${w}.subagent`, "null unless kind is subagent_spawn");
}
