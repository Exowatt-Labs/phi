/**
 * Target context-window check (params.v6.switches.targetContextCheck; absent = off, every existing digest unchanged).
 * Before a router switch is applied, the live context (recorder: last assistant usage, counted by the model that served it)
 * is converted to the TARGET's tokenizer units with params.v6.ev.tokenRatio, the messages after that usage are added as a bounded
 * chars/4 estimate, and the sum plus params.v6.longContext.safetyMarginTokens is compared with the target's window (Phi
 * model registry).
 * - k: same group 1, a measured pair its k; an UNKNOWN unit model is bounded by the worst-case measured k into the target's
 *   group (`kSource: "bound_unknown_unit"`); a target or unit model outside every group is `unknown`, never guessed.
 * - A target with the current action's provider and model (an effort move) is not checked: its window holds the context now.
 * - Proposals (up / down / return): the first candidate that fits; none → blocked. Candidates: the target, its same-model
 *   variants in the pool, then the declared long-context (longContext.oneM) variant when verified.
 * - Serving (outage / refusal fallback): the first fit in preference order; with none, the largest-window unknown candidate
 *   (logged `target_window_unknown`) rather than leaving the session without service. A known overflow is never taken.
 * - Hard-rule hold (pickHoldTarget): the largest window among the candidates that fit.
 */

import type { ExactAction } from "../contracts/core.ts";
import type { EffortCollapseParams } from "./effort-collapse.ts";
import { modelKeyOf, tokenRatioK, type TokenRatioParams, type UnitUnknownCause } from "./token-ratio.ts";

export type TargetWindowVerdict = "fits" | "exceeds" | "unknown";
export type TargetWindowBlock = "target_window_exceeded" | "target_window_unknown";
export type TargetWindowKSource = "same_model" | "same_group" | "measured" | "bound_unknown_unit" | null;

/** One candidate's check; every field is a JSON value (decision-row / serving-health ready). */
export interface TargetWindowCheck {
  readonly target: string;
  readonly verdict: TargetWindowVerdict;
  /** Live context size in the unit model's tokens (null = unknown). */
  readonly contextTokens: number | null;
  readonly unitModel: string | null;
  readonly k: number | null;
  readonly kSource: TargetWindowKSource;
  /** contextTokens × k, rounded up (null = unknown). */
  readonly convertedTokens: number | null;
  /** ESTIMATE (chars / 4) of the messages after the last assistant usage, before conversion. */
  readonly trailingTokensEstimate: number;
  /** trailingTokensEstimate × the worst-case measured k into the target's group (boundedK; 1 when the target has no group). */
  readonly trailingTokensTarget: number;
  readonly window: number | null;
  readonly marginTokens: number;
  readonly reason: string;
}

export interface TargetWindowInput {
  readonly tokenRatio: TokenRatioParams;
  readonly unitModel: string | null;
  readonly unitUnknownCause?: UnitUnknownCause | null;
  readonly contextTokens: number | null;
  readonly marginTokens: number;
  /** Context window of `<provider>/<model>` (Phi model registry), null when unknown. */
  readonly windowOf: (target: ExactAction) => number | null;
  /** trailingTokensEstimate (absent = 0). */
  readonly trailingTokens?: number | null;
  /** The action serving now: a target with its provider and model is not checked (absent = always check). */
  readonly current?: ExactAction | null;
}

const fmt = (a: ExactAction): string => `${a.providerId}/${a.modelId}@${a.effort}`;

/** Worst-case measured k into `toModel`'s group (1 for the group itself); null when `toModel` has no group. */
export function boundedK(p: TokenRatioParams, toModel: string): number | null {
  const gt = p.groups[toModel];
  if (gt === undefined) return null;
  return Math.max(1, ...p.ratios.filter((r) => r.to === gt).map((r) => r.k));
}

export function checkTargetWindow(i: TargetWindowInput, target: ExactAction): TargetWindowCheck {
  const raw = i.windowOf(target);
  const window = typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : null;
  const trailingRaw = Math.max(0, Math.ceil(i.trailingTokens ?? 0));
  // The chars/4 estimate has no tokenizer: bound it like an unknown unit (worst-case measured k into the target's group).
  const trailing = Math.ceil(trailingRaw * (boundedK(i.tokenRatio, modelKeyOf(target)) ?? 1));
  const base = { target: fmt(target), contextTokens: i.contextTokens, unitModel: i.unitModel, trailingTokensEstimate: trailingRaw, trailingTokensTarget: trailing, window, marginTokens: i.marginTokens };
  if (i.current != null && i.current.providerId === target.providerId && i.current.modelId === target.modelId) {
    return { ...base, verdict: "fits", k: null, kSource: "same_model", convertedTokens: null, reason: "same provider/model as the current action (window unchanged; not checked)" };
  }
  if (i.contextTokens === null) return { ...base, verdict: "unknown", k: null, kSource: null, convertedTokens: null, reason: "context size unknown" };
  const key = modelKeyOf(target);
  const looked = tokenRatioK(i.tokenRatio, i.unitModel, key, i.unitUnknownCause ?? null);
  let k = looked.k, why = looked.why, kSource: TargetWindowKSource = k === null ? null : k === 1 ? "same_group" : "measured";
  if (k === null && i.unitModel === null) {
    k = boundedK(i.tokenRatio, key);
    if (k !== null) { kSource = "bound_unknown_unit"; why = `${looked.why}; bounded at the worst-case measured k ${k} into ${key}'s group`; }
  }
  if (k === null) return { ...base, verdict: "unknown", k: null, kSource: null, convertedTokens: null, reason: why };
  const convertedTokens = Math.ceil(i.contextTokens * k);
  if (window === null) return { ...base, verdict: "unknown", k, kSource, convertedTokens, reason: `${key} window unknown` };
  const total = convertedTokens + trailing + i.marginTokens;
  const fits = total <= window;
  return { ...base, verdict: fits ? "fits" : "exceeds", k, kSource, convertedTokens,
    reason: `${convertedTokens} + ${trailing} (trailing estimate × bounded k) + ${i.marginTokens} ${fits ? "≤" : ">"} ${window} (${why})` };
}

export type TargetWindowGate = (target: ExactAction) => TargetWindowCheck;

export function targetWindowGate(i: TargetWindowInput): TargetWindowGate {
  return (target) => checkTargetWindow(i, target);
}

/**
 * Estimated tokens (chars / 4) of the messages after the last assistant message with usage (Phi branch entries or plain
 * messages): text, tool-call arguments and tool results. Error / aborted / zero-usage assistant messages do not count as
 * the last usage (they keep the previous context size).
 */
export function trailingTokensEstimate(entries: readonly unknown[]): number {
  const msgs = entries.map((e) => {
    const o = e as { readonly type?: unknown; readonly message?: unknown; readonly role?: unknown };
    return (o?.type === "message" ? o.message : o?.role !== undefined ? o : null) as { readonly role?: unknown; readonly content?: unknown; readonly usage?: unknown; readonly stopReason?: unknown } | null;
  }).filter((m) => m !== null);
  const hasUsage = (m: (typeof msgs)[number]) => {
    const t = (m!.usage as { totalTokens?: unknown } | undefined)?.totalTokens;
    return m!.role === "assistant" && typeof t === "number" && t > 0 && m!.stopReason !== "error" && m!.stopReason !== "aborted";
  };
  let last = -1;
  for (let j = msgs.length - 1; j >= 0; j -= 1) if (hasUsage(msgs[j]!)) { last = j; break; }
  let chars = 0;
  for (const m of msgs.slice(last + 1)) {
    const c = m!.content;
    if (typeof c === "string") { chars += c.length; continue; }
    if (!Array.isArray(c)) continue;
    for (const b of c as { readonly type?: unknown; readonly text?: unknown; readonly arguments?: unknown }[]) {
      if (typeof b?.text === "string") chars += b.text.length;
      else if (b?.type === "toolCall") chars += JSON.stringify(b.arguments ?? null).length;
    }
  }
  return Math.ceil(chars / 4);
}

/** params.v6.longContext.oneM (only its declared, verified models are offered). */
export interface OneMVariant { readonly provider: string; readonly models: readonly string[]; readonly status: "verified" | "unknown" }

/**
 * Candidates for a proposal target: the target, then the same model id at the same effort under another provider in the
 * pool, then the verified long-context variant (e.g. exowatt/opus@medium → exowatt-1m/opus@medium) when not pooled.
 * Nothing else: an up / down move never skips to a different model because of the window.
 */
export function proposalWindowCandidates(target: ExactAction, pool: readonly { readonly action: ExactAction }[] | undefined, oneM?: OneMVariant | null): readonly ExactAction[] {
  const out = [target, ...(pool ?? []).map((e) => e.action).filter((a) => a.modelId === target.modelId && a.effort === target.effort && a.providerId !== target.providerId)];
  if (oneM != null && oneM.status === "verified" && oneM.models.includes(target.modelId) && !out.some((a) => a.providerId === oneM.provider)) {
    out.push(Object.freeze({ providerId: oneM.provider, modelId: target.modelId, effort: target.effort }));
  }
  return out;
}

export interface ProposalWindowPick {
  /** Candidate taken; null = blocked. */
  readonly to: ExactAction | null;
  readonly blocked: TargetWindowBlock | null;
  readonly checks: readonly TargetWindowCheck[];
}

const blockOf = (checks: readonly TargetWindowCheck[]): TargetWindowBlock => (checks.some((r) => r.verdict === "unknown") ? "target_window_unknown" : "target_window_exceeded");

/** Proposal rule: the first candidate that fits; none → blocked (`target_window_unknown` when any fit was unknown). */
export function pickProposalTarget(gate: TargetWindowGate, candidates: readonly ExactAction[]): ProposalWindowPick {
  const checks: TargetWindowCheck[] = [];
  for (const c of candidates) {
    const r = gate(c);
    checks.push(r);
    if (r.verdict === "fits") return { to: c, blocked: null, checks };
  }
  return { to: null, blocked: blockOf(checks), checks };
}

/** Hard-rule hold rule: the largest window among the candidates that fit (ties keep the order); none → blocked. */
export function pickHoldTarget(gate: TargetWindowGate, candidates: readonly ExactAction[]): ProposalWindowPick {
  const checks = candidates.map((c) => gate(c));
  let best = -1;
  checks.forEach((r, j) => { if (r.verdict === "fits" && (best < 0 || (r.window ?? 0) > (checks[best]!.window ?? 0))) best = j; });
  return best < 0 ? { to: null, blocked: blockOf(checks), checks } : { to: candidates[best]!, blocked: null, checks };
}

export interface ServingWindowPick<T> {
  readonly pick: T | null;
  /** The pick's fit is unknown (no candidate was known to fit): logged `target_window_unknown`. */
  readonly windowUnknown: boolean;
  readonly checks: readonly TargetWindowCheck[];
}

/**
 * Serving rule over candidates already in preference order: the first fit; else the unknown candidate with the largest
 * window (unknown window counts as smallest; ties keep preference order); known overflows never.
 */
export function pickServingTarget<T>(gate: TargetWindowGate, ordered: readonly T[], actionOf: (t: T) => ExactAction): ServingWindowPick<T> {
  const checks: TargetWindowCheck[] = [];
  let best: { readonly t: T; readonly w: number } | null = null;
  for (const t of ordered) {
    const r = gate(actionOf(t));
    checks.push(r);
    if (r.verdict === "fits") return { pick: t, windowUnknown: false, checks };
    if (r.verdict === "unknown") {
      const w = r.window ?? Number.NEGATIVE_INFINITY;
      if (best === null || w > best.w) best = { t, w };
    }
  }
  return { pick: best?.t ?? null, windowUnknown: best !== null, checks };
}

/**
 * Pool as seen from a long-context provider variant the router applied (e.g. exowatt-1m/opus@medium, not pooled): every
 * entry of its base model (the pooled provider serving the same model id) is relabelled to the variant's provider, so the
 * variant inherits its base entries' ranks, family and neighbours (no added ties). Unchanged for any other action.
 */
export function variantPool<T extends { readonly action: ExactAction }>(pool: readonly T[], variant: ExactAction | null, oneM: OneMVariant | null): readonly T[] {
  if (variant === null || oneM === null || oneM.status !== "verified" || variant.providerId !== oneM.provider || !oneM.models.includes(variant.modelId)) return pool;
  if (pool.some((e) => e.action.providerId === variant.providerId && e.action.modelId === variant.modelId)) return pool;
  // Same effort, else (a collapsed rung, e.g. exowatt-1m/opus@high over a pool holding only opus@medium) any entry of the model.
  const base = pool.find((e) => e.action.modelId === variant.modelId && e.action.effort === variant.effort) ?? pool.find((e) => e.action.modelId === variant.modelId);
  if (base === undefined) return pool;
  const bp = base.action.providerId;
  return Object.freeze(pool.map((e) => (e.action.providerId === bp && e.action.modelId === variant.modelId
    ? Object.freeze({ ...e, action: Object.freeze({ ...e.action, providerId: variant.providerId }) }) : e)));
}

/**
 * Effort-collapse params whose groups also cover the verified longContext.oneM provider variants (a group of a declared
 * oneM model is copied to the variant provider), so a variant collapses exactly like its base. Unchanged otherwise.
 */
export function collapseWithVariants(p: EffortCollapseParams | null, oneM: OneMVariant | null): EffortCollapseParams | null {
  if (p === null || oneM === null || oneM.status !== "verified") return p;
  const extra = p.groups.filter((g) => oneM.models.includes(g.modelId) && g.providerId !== oneM.provider && !p.groups.some((h) => h.providerId === oneM.provider && h.modelId === g.modelId))
    .map((g) => Object.freeze({ ...g, providerId: oneM.provider }));
  return extra.length === 0 ? p : Object.freeze({ ...p, groups: Object.freeze([...p.groups, ...extra]) });
}

/**
 * EV price-source prefix for a move from / to a long-context provider variant (no measured price of its own:
 * gateway-price-card-v2 absentFromGateway). "" when the switch is off (switch-off EV rows unchanged) or no side is a variant.
 */
export function oneMPriceNote(switchOn: boolean, oneMProvider: string, from: ExactAction, to: ExactAction,
  rateOf: (key: string) => { readonly short: { readonly input: number; readonly output: number } } | undefined): string {
  const variant = switchOn ? [from, to].find((a) => a.providerId === oneMProvider) : undefined;
  if (variant === undefined) return "";
  const r = rateOf(`${variant.providerId}/${variant.modelId}`);
  return `${variant.providerId}/${variant.modelId} price copied from the ${variant.modelId} alias, flat ${r === undefined ? "unknown" : `$${r.short.input}/$${r.short.output}`} per Anthropic's page; billing above 200K is unmeasured; `;
}

export const targetWindowJson =(checks: readonly TargetWindowCheck[]): Record<string, unknown>[] => checks.map((c) => ({ ...c }));
