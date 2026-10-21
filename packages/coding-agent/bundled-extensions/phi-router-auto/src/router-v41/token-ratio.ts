/**
 * Cross-model token units (params.v6.ev.tokenRatio, optional; absent ⇒ off and not re-emitted, every existing digest
 * unchanged). The live context size is the last assistant usage, counted by the tokenizer of the model that served it; a
 * switch target bills the same conversation in its own units. k(from → to) converts: same token group ⇒ 1; a declared
 * group pair ⇒ its measured k; anything else ⇒ unknown (callers fail closed: EV `ev_unknown`, cost guard amounts unknown).
 * Used by the EV gate, the down-move cost guard, the return price rule and the switch-target window check (target-window.ts).
 * NOT by the turn-start long-context check of the current action: installed Phi's getContextUsage already counts in the
 * current model's units (it ignores usage reported by other models).
 * Table and evidence: eval/catalogue/token-ratio-v1/token-ratio-v1.json (derive.mjs).
 */

import type { ExactAction } from "../contracts/core.ts";

export const TOKEN_RATIO_REVISION = "token-ratio/v1" as const;

export interface TokenRatioEntry { readonly from: string; readonly to: string; readonly k: number }
export interface TokenRatioParams {
  readonly revision: typeof TOKEN_RATIO_REVISION;
  /** `<provider>/<model>` → tokenizer group id. */
  readonly groups: Readonly<Record<string, string>>;
  readonly ratios: readonly TokenRatioEntry[];
  readonly evidenceRef: string;
}
export interface TokenRatioLookup { readonly k: number | null; readonly why: string }
/** Why a context's token unit is unknown: served through a gateway fallback route, or Phi recorded no provider/model. */
export type UnitUnknownCause = "gateway_fallback" | "unrecorded";

export const modelKeyOf = (a: Pick<ExactAction, "providerId" | "modelId">): string => `${a.providerId}/${a.modelId}`;

/** k for a context counted by `unitModel` re-billed by `toModel` (both `<provider>/<model>`). `unknownCause` only words a null unit. */
export function tokenRatioK(p: TokenRatioParams, unitModel: string | null, toModel: string, unknownCause: UnitUnknownCause | null = null): TokenRatioLookup {
  if (unitModel === null) {
    return { k: null, why: unknownCause === "gateway_fallback" ? "context token unit unknown (last usage served through a gateway fallback route)" : "context token unit unknown (model of the last usage)" };
  }
  const gu = p.groups[unitModel], gt = p.groups[toModel];
  if (gu === undefined) return { k: null, why: `${unitModel} has no token group in params.v6.ev.tokenRatio` };
  if (gt === undefined) return { k: null, why: `${toModel} has no token group in params.v6.ev.tokenRatio` };
  if (gu === gt) return { k: 1, why: `same token group ${gu}` };
  const r = p.ratios.find((x) => x.from === gu && x.to === gt);
  return r === undefined ? { k: null, why: `no ratio ${gu} → ${gt}` } : { k: r.k, why: `ratio ${gu} → ${gt} ${r.k}` };
}

/** contextTokens (counted by `unitModel`) in `toModel`'s units; null when the count or k is unknown. */
export function convertContext(p: TokenRatioParams, unitModel: string | null, contextTokens: number | null, toModel: string): number | null {
  const { k } = tokenRatioK(p, unitModel, toModel);
  return contextTokens === null || k === null ? null : contextTokens * k;
}

/**
 * Price tiers to compare two actions at when each side's context is converted to its own units: one tier when both sides
 * fall in it, else both tiers (the same rule as an unknown context).
 */
export function contextTiers(longTierAboveTokens: number, contexts: readonly (number | null)[]): readonly ("short" | "long")[] {
  if (contexts.some((c) => c === null)) return ["short", "long"];
  const tiers = [...new Set(contexts.map((c) => (c! > longTierAboveTokens ? "long" as const : "short" as const)))];
  return tiers.length === 1 ? tiers : ["short", "long"];
}

/**
 * Unit model of a completed assistant message for the live recorder: `<provider>/<model>` Phi recorded on it, or null when
 * either is absent, or when the gateway reported serving it through a fallback route (the served tokenizer is then not
 * established from the request: fail closed, even for a same-family fallback).
 */
export function messageUnitModel(message: { readonly provider?: unknown; readonly model?: unknown }, gatewayFallback: boolean | "unknown" | null): string | null {
  if (gatewayFallback === true) return null;
  return typeof message.provider === "string" && message.provider !== "" && typeof message.model === "string" && message.model !== "" ? `${message.provider}/${message.model}` : null;
}

/** Why messageUnitModel is null for this message (null when the unit is known). */
export function messageUnitUnknownCause(message: { readonly provider?: unknown; readonly model?: unknown }, gatewayFallback: boolean | "unknown" | null): UnitUnknownCause | null {
  if (messageUnitModel(message, gatewayFallback) !== null) return null;
  return gatewayFallback === true ? "gateway_fallback" : "unrecorded";
}

/**
 * Whether an assistant message leaves the previous context size and unit in place for EV pricing (params.v6.ev.tokenRatio):
 * error / aborted, or usage exactly 0 — the messages Phi's getAssistantUsage skips. A normal message with ABSENT usage is not
 * skipped: it resets the size to unknown (fail closed, as before).
 */
export function keepsPreviousContext(message: { readonly stopReason?: unknown }, totalTokens: number | null): boolean {
  return message.stopReason === "error" || message.stopReason === "aborted" || totalTokens === 0;
}

const fail = (w: string, why: string): never => { throw new TypeError(`${w}: ${why}`); };
const MODEL_KEY = /^[^/\s]+\/[^/@\s]+$/;
function exact(v: unknown, w: string, keys: readonly string[]): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) fail(w, "must be an object");
  const o = v as Record<string, unknown>;
  for (const k of keys) if (!Object.hasOwn(o, k)) fail(w, `missing ${k}`);
  for (const k of Object.keys(o)) if (!keys.includes(k)) fail(w, `unknown key ${JSON.stringify(k)}`);
  return o;
}

export function parseTokenRatioParams(raw: unknown, where = "params.v6.ev.tokenRatio"): TokenRatioParams {
  const o = exact(raw, where, ["revision", "groups", "ratios", "evidenceRef"]);
  if (o.revision !== TOKEN_RATIO_REVISION) fail(`${where}.revision`, `must be ${TOKEN_RATIO_REVISION}`);
  if (typeof o.evidenceRef !== "string" || o.evidenceRef === "") fail(`${where}.evidenceRef`, "must be a non-empty string");
  const g = o.groups;
  if (typeof g !== "object" || g === null || Array.isArray(g) || Object.keys(g).length === 0) fail(`${where}.groups`, "must be a non-empty object");
  for (const [m, id] of Object.entries(g as Record<string, unknown>)) {
    if (!MODEL_KEY.test(m)) fail(`${where}.groups`, `key ${JSON.stringify(m)} must be <provider>/<model>`);
    if (typeof id !== "string" || id === "") fail(`${where}.groups.${m}`, "must be a non-empty group id");
  }
  const ids = new Set(Object.values(g as Record<string, string>));
  if (!Array.isArray(o.ratios)) fail(`${where}.ratios`, "must be an array");
  const seen = new Set<string>();
  const ratios = (o.ratios as unknown[]).map((x, i): TokenRatioEntry => {
    const w = `${where}.ratios[${i}]`;
    const r = exact(x, w, ["from", "to", "k"]);
    for (const k of ["from", "to"] as const) if (typeof r[k] !== "string" || !ids.has(r[k] as string)) fail(`${w}.${k}`, "must be a group id declared in groups");
    if (r.from === r.to) fail(w, "from = to (a group's own ratio is 1)");
    if (typeof r.k !== "number" || !Number.isFinite(r.k) || r.k < 0.01 || r.k > 100) fail(`${w}.k`, "must be a number in [0.01, 100]");
    const key = `${r.from}→${r.to}`;
    if (seen.has(key)) fail(w, `duplicate pair ${key}`);
    seen.add(key);
    return Object.freeze({ from: r.from as string, to: r.to as string, k: r.k as number });
  });
  return Object.freeze({ revision: TOKEN_RATIO_REVISION, groups: Object.freeze({ ...(g as Record<string, string>) }), ratios: Object.freeze(ratios), evidenceRef: o.evidenceRef as string });
}

export function tokenRatioParamsJson(p: TokenRatioParams): Record<string, unknown> {
  return { revision: p.revision, groups: { ...p.groups }, ratios: p.ratios.map((r) => ({ ...r })), evidenceRef: p.evidenceRef };
}
