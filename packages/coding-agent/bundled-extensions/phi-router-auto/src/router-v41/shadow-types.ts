/**
 * Real-Phi shadow mode (switch `params.switches.shadowOnly` or flag `--router-shadow-only`): closed code sets and the
 * fail-closed shape checks of the decision-log `shadow` header field and the `shadow_suppressed` control row, shared by
 * the extension (writer) and the decision-log parser (parse.ts). No imports.
 */

export const SHADOW_SCHEMA = "router_shadow/v1" as const;
export const SHADOW_SUPPRESSED_SCHEMA = "router_shadow_suppressed/v1" as const;
/** Control code of the row that records one apply call the shadow suppressed (detail: what, never content). */
export const SHADOW_SUPPRESSED_CONTROL = "shadow_suppressed" as const;
/** Control code of a router diagnostic (record() event) written to the decision log in shadow (session entries are dropped). */
export const SHADOW_RECORD_CONTROL = "shadow_record" as const;
export const SHADOW_RECORD_SCHEMA = "router_shadow_record/v1" as const;
/** Control code of the shadow queue statistics row written at session shutdown. */
export const SHADOW_QUEUE_STATS_CONTROL = "shadow_queue_stats" as const;
export const SHADOW_QUEUE_STATS_SCHEMA = "router_shadow_queue_stats/v1" as const;
/** What turned shadow on. */
export const SHADOW_SOURCES = ["params", "flag", "params+flag"] as const;
export type ShadowSource = (typeof SHADOW_SOURCES)[number];
/**
 * Suppressed apply calls: native setters, injected messages, a tool-call hold, an in-place tool-input or message rewrite,
 * a non-empty hook result (prompt/system-prompt injection, input transform, tool-result rewrite), a run abort.
 */
export const SHADOW_SUPPRESSED_CALLS = ["set_model", "set_thinking_level", "send_message", "send_user_message", "tool_call_block", "tool_input_mutation", "message_mutation", "hook_result", "abort"] as const;
export type ShadowSuppressedCall = (typeof SHADOW_SUPPRESSED_CALLS)[number];

/** `row.shadow`: stamped on every decision row written while shadow is on. */
export interface ShadowStamp {
  readonly schema: typeof SHADOW_SCHEMA;
  /** Always false: the router applied nothing (row.actions.applied is the action Phi kept in force). */
  readonly applied: false;
  readonly source: ShadowSource;
  /** Phi hook whose (detached) handler wrote the row; null outside a hook (timers, commands). */
  readonly hook: string | null;
  /** Milliseconds between Phi emitting that hook and the router's handler starting (shadow queue lag); null outside a hook. */
  readonly lagMs: number | null;
  /** The router's own applied evidence (what it would have applied), when the row carried an action triple. */
  readonly routerApplied: unknown;
  /** The router's virtual action differs from the action Phi reports (after a would-be switch, until a real selection). */
  readonly diverged: boolean;
  /** That virtual action while diverged; null otherwise. */
  readonly virtual: { readonly providerId: string; readonly modelId: string; readonly effort: string } | null;
  /** Serving rows only: the router's own action before any apply. */
  readonly issuingVirtual?: { readonly providerId: string; readonly modelId: string; readonly effort: string };
  /** Serving rows only: the failure was observed on a model other than the router's (decision about the observed model). */
  readonly basis?: "observed_model";
  /** Serving rows only, with basis: would the same failure have hit the router's model (gateway / family scope) or not. */
  readonly counterfactual?: "comparable" | "not_comparable";
  /** Serving rows only: the would-be target already was the router's action (nothing applied, no switch). */
  readonly unchanged?: true;
}

/** `shadow_suppressed` control detail: metadata only (no message content, no tool arguments). */
export interface ShadowSuppressedDetail {
  readonly schema: typeof SHADOW_SUPPRESSED_SCHEMA;
  readonly call: ShadowSuppressedCall;
  readonly hook: string | null;
  /** set_model: provider/model; set_thinking_level: the effort; else null. */
  readonly target: string | null;
  readonly customType: string | null;
  readonly deliverAs: string | null;
  readonly triggerTurn: boolean | null;
  /** hook_result / tool_call_block: the result's top-level keys (no values). */
  readonly resultKeys: readonly string[] | null;
}

type Obj = Record<string, unknown>;
export interface ShadowShapeError { readonly where: string; readonly why: string }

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
const strOrNull = (v: unknown, w: string, max = 200): string | null =>
  (v === null ? null : typeof v === "string" && v !== "" && v.length <= max ? v : fail(w, `must be a non-empty string (≤ ${max} chars) or null`));
const oneOf = <T extends string>(v: unknown, xs: readonly T[], w: string): T => ((xs as readonly unknown[]).includes(v) ? (v as T) : fail(w, `must be one of ${xs.join(",")}`));

const run = (f: () => void): ShadowShapeError | null => {
  try { f(); return null; } catch (e) { if (e instanceof ShapeError) return { where: e.where, why: e.why }; throw e; }
};

/** Shape check of `row.shadow`. Returns null when valid. */
export function shadowStampShapeError(raw: unknown, where = "record.shadow"): ShadowShapeError | null {
  return run(() => {
    const SERVING_LABELS = ["issuingVirtual", "basis", "counterfactual", "unchanged"];
    const present = SERVING_LABELS.filter((k) => Object.hasOwn(raw as object, k));
    const o = obj(raw, where, ["schema", "applied", "source", "hook", "lagMs", "routerApplied", "diverged", "virtual", ...present]);
    if (o.issuingVirtual !== undefined) {
      const v = obj(o.issuingVirtual, `${where}.issuingVirtual`, ["providerId", "modelId", "effort"]);
      for (const k of ["providerId", "modelId", "effort"]) strOrNull(v[k], `${where}.issuingVirtual.${k}`) ?? fail(`${where}.issuingVirtual.${k}`, "must be a string");
    }
    if (o.basis !== undefined && o.basis !== "observed_model") fail(`${where}.basis`, "must be observed_model");
    if (o.counterfactual !== undefined && o.counterfactual !== "comparable" && o.counterfactual !== "not_comparable") fail(`${where}.counterfactual`, "must be comparable|not_comparable");
    if ((o.basis === undefined) !== (o.counterfactual === undefined)) fail(`${where}.counterfactual`, "present exactly with basis");
    if (o.unchanged !== undefined && o.unchanged !== true) fail(`${where}.unchanged`, "must be true when present");
    if (typeof o.diverged !== "boolean") fail(`${where}.diverged`, "must be a boolean");
    if (o.virtual !== null) {
      const v = obj(o.virtual, `${where}.virtual`, ["providerId", "modelId", "effort"]);
      for (const k of ["providerId", "modelId", "effort"]) strOrNull(v[k], `${where}.virtual.${k}`) ?? fail(`${where}.virtual.${k}`, "must be a string");
    }
    if ((o.virtual !== null) !== (o.diverged === true)) fail(`${where}.virtual`, "present exactly when diverged");
    if (o.schema !== SHADOW_SCHEMA) fail(`${where}.schema`, `must be ${SHADOW_SCHEMA}`);
    if (o.applied !== false) fail(`${where}.applied`, "must be false (a shadow row never applies)");
    oneOf(o.source, SHADOW_SOURCES, `${where}.source`);
    strOrNull(o.hook, `${where}.hook`, 64);
    if (o.lagMs !== null && !(typeof o.lagMs === "number" && Number.isFinite(o.lagMs) && o.lagMs >= 0)) fail(`${where}.lagMs`, "must be a finite number ≥ 0 or null");
    if (o.routerApplied !== null && (typeof o.routerApplied !== "object" || Array.isArray(o.routerApplied))) fail(`${where}.routerApplied`, "must be an evidence object or null");
  });
}

/** Shape check of a `shadow_suppressed` control detail. Returns null when valid. */
export function shadowSuppressedShapeError(raw: unknown, where = "record.detail"): ShadowShapeError | null {
  return run(() => {
    const o = obj(raw, where, ["schema", "call", "hook", "target", "customType", "deliverAs", "triggerTurn", "resultKeys"]);
    if (o.schema !== SHADOW_SUPPRESSED_SCHEMA) fail(`${where}.schema`, `must be ${SHADOW_SUPPRESSED_SCHEMA}`);
    oneOf(o.call, SHADOW_SUPPRESSED_CALLS, `${where}.call`);
    strOrNull(o.hook, `${where}.hook`, 64);
    strOrNull(o.target, `${where}.target`);
    strOrNull(o.customType, `${where}.customType`);
    strOrNull(o.deliverAs, `${where}.deliverAs`, 32);
    if (o.triggerTurn !== null && typeof o.triggerTurn !== "boolean") fail(`${where}.triggerTurn`, "must be a boolean or null");
    if (o.resultKeys !== null) {
      if (!Array.isArray(o.resultKeys) || o.resultKeys.length > 16) fail(`${where}.resultKeys`, "must be an array (≤ 16) or null");
      (o.resultKeys as unknown[]).forEach((k, i) => strOrNull(k, `${where}.resultKeys[${i}]`, 64) ?? fail(`${where}.resultKeys[${i}]`, "must be a string"));
    }
  });
}

/** Shape check of a `shadow_record` detail: schema, event name and a plain metadata object. Returns null when valid. */
export function shadowRecordShapeError(raw: unknown, where = "record.detail"): ShadowShapeError | null {
  return run(() => {
    const o = obj(raw, where, ["schema", "event", "data"]);
    if (o.schema !== SHADOW_RECORD_SCHEMA) fail(`${where}.schema`, `must be ${SHADOW_RECORD_SCHEMA}`);
    strOrNull(o.event, `${where}.event`, 64) ?? fail(`${where}.event`, "must be a string");
    if (typeof o.data !== "object" || o.data === null || Array.isArray(o.data)) fail(`${where}.data`, "must be an object");
  });
}

const STATS_NUMS = ["dispatched", "dropped", "throttled", "maxDepth", "timeouts", "errors", "maxLagMs"] as const;
/**
 * Optional loss counters (absent on rows written before them): decision-log rows the writer refused, and async Jev gate
 * checks that never asked (egress refused) or failed. Both leave only a session entry, which shadow drops.
 */
const STATS_LOSS_COUNTS = ["logWriteFailures", "gateJevAsyncEgressRefused", "gateJevAsyncErrors"] as const;
/** Shape check of a `shadow_queue_stats` detail. Returns null when valid. */
export function shadowQueueStatsShapeError(raw: unknown, where = "record.detail"): ShadowShapeError | null {
  return run(() => {
    const losses = STATS_LOSS_COUNTS.filter((k) => typeof raw === "object" && raw !== null && Object.hasOwn(raw, k));
    const o = obj(raw, where, ["schema", ...STATS_NUMS, "droppedByHook", "suppressed", "droppedSilently", "drained", ...losses]);
    for (const k of losses) if (!(typeof o[k] === "number" && Number.isInteger(o[k]) && (o[k] as number) >= 0)) fail(`${where}.${k}`, "must be an integer ≥ 0");
    if (o.schema !== SHADOW_QUEUE_STATS_SCHEMA) fail(`${where}.schema`, `must be ${SHADOW_QUEUE_STATS_SCHEMA}`);
    for (const k of STATS_NUMS) if (!(typeof o[k] === "number" && Number.isFinite(o[k]) && (o[k] as number) >= 0)) fail(`${where}.${k}`, "must be a finite number ≥ 0");
    for (const k of ["droppedByHook", "suppressed", "droppedSilently"]) {
      const m = o[k];
      if (typeof m !== "object" || m === null || Array.isArray(m)) fail(`${where}.${k}`, "must be an object of counts");
      for (const [n, c] of Object.entries(m as Record<string, unknown>)) if (n.length > 64 || !(typeof c === "number" && Number.isInteger(c) && c >= 0)) fail(`${where}.${k}`, "counts only");
    }
    if (typeof o.drained !== "boolean") fail(`${where}.drained`, "must be a boolean");
  });
}
