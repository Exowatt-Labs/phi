/**
 * OWNER: router-v5 `serving` online health (switch `servingOnlineHealth`, params.serving.online). Pure; no I/O.
 * Human-approved 2026-10-09: serving health learns online, Ramp-style; routing-quality thresholds do not (batch only).
 *
 * Method (Ramp, docs/research/2026-10-05-ramp-router-deep-dive.md): P(bad) = P(fail) + (1 − P(fail))·P(latency > D).
 *  - P(fail): Beta posterior on provider-side failures per (provider, model), combined with a per-provider posterior
 *    fed by gateway-scope failures: P(fail) = 1 − (1 − p_model)(1 − p_gateway). Not-serving outcomes (context
 *    overflow, refusal, invalid request, user abort; serving-errors.ts) never reach it. Counts decay with a half-life
 *    (Ramp's EWMA role: an outage fades once the provider recovers).
 *  - Latency: Normal-Inverse-Gamma posterior on ln(ms) per (provider, model, effort), one for time to first stream
 *    progress (TTFT) and one for the total call time of successful calls; decayed weighted sufficient statistics.
 *    P(late) is the Student-t posterior predictive tail at ln D. Failed / deadline-aborted calls add no latency
 *    observation (censored; a deadline abort is counted as a failure).
 * Uses: (a) order fallback candidates inside one rank band (quality rank from params.pool stays primary),
 * (b) per-model stall deadline from the TTFT posterior, (c) open a model breaker when its P(fail) is high.
 * A key's estimates replace the declared priors only after `minObservations` observations.
 */

import type { ExactAction } from "../contracts/core.ts";
import type { ServingOutcome } from "./serving-errors.ts";
import type { ServingJsonValue, ServingOnlineParams } from "./serving-types.ts";

/** Decayed Beta counts: `fail` / `ok` weights (decayed), raw observation count `n`, last decay time. */
export interface FailStats { readonly fail: number; readonly ok: number; readonly n: number; readonly atMs: number }
/** Decayed weighted log-latency statistics (weighted Welford): weight `w`, mean, sum of squared deviations `m2`. */
export interface LatStats { readonly w: number; readonly mean: number; readonly m2: number; readonly n: number; readonly atMs: number }

export interface OnlineHealth {
  /** key `provider/model`: model-scope failures and successes. */
  readonly models: Readonly<Record<string, FailStats>>;
  /** key `provider`: gateway-scope failures and provider answers. */
  readonly gateways: Readonly<Record<string, FailStats>>;
  /** key `provider/model@effort`: ln(ms) to first stream progress. */
  readonly ttft: Readonly<Record<string, LatStats>>;
  /** key `provider/model@effort`: ln(ms) of a successful call (request → message_end). */
  readonly total: Readonly<Record<string, LatStats>>;
  /** Thompson draws made so far (the PRNG stream index; makes a replay reproducible). */
  readonly draws: number;
}

export const SERVING_HEALTH_SNAPSHOT_SCHEMA = "phi-router.serving-health.v1" as const;

export function initialOnlineHealth(): OnlineHealth {
  return Object.freeze({ models: Object.freeze({}), gateways: Object.freeze({}), ttft: Object.freeze({}), total: Object.freeze({}), draws: 0 });
}

export const onlineModelKey = (a: ExactAction): string => `${a.providerId}/${a.modelId}`;
export const onlineActionKey = (a: ExactAction): string => `${a.providerId}/${a.modelId}@${a.effort}`;

const decayFactor = (fromMs: number, toMs: number, halfLifeMs: number): number => (toMs <= fromMs ? 1 : 0.5 ** ((toMs - fromMs) / halfLifeMs));

function decayFail(s: FailStats | undefined, now: number, halfLifeMs: number): FailStats {
  if (s === undefined) return { fail: 0, ok: 0, n: 0, atMs: now };
  const f = decayFactor(s.atMs, now, halfLifeMs);
  return { fail: s.fail * f, ok: s.ok * f, n: s.n, atMs: Math.max(s.atMs, now) };
}
function decayLat(s: LatStats | undefined, now: number, halfLifeMs: number): LatStats {
  if (s === undefined) return { w: 0, mean: 0, m2: 0, n: 0, atMs: now };
  const f = decayFactor(s.atMs, now, halfLifeMs);
  return { w: s.w * f, mean: s.mean, m2: s.m2 * f, n: s.n, atMs: Math.max(s.atMs, now) };
}
function addLat(s: LatStats, x: number): LatStats {
  const w = s.w + 1;
  const delta = x - s.mean;
  const mean = s.w === 0 ? x : s.mean + delta / w;
  return Object.freeze({ w, mean, m2: s.m2 + delta * (x - mean), n: s.n + 1, atMs: s.atMs });
}

/** Timing of one finished call (ms); undefined when not observed. */
export interface CallTiming { readonly ttftMs?: number | undefined; readonly totalMs?: number | undefined }

/** Update with one finished call of `action` (not-serving outcomes are ignored). */
export function observeOnline(h: OnlineHealth, action: ExactAction, outcome: ServingOutcome, timing: CallTiming, now: number, p: ServingOnlineParams): OnlineHealth {
  if (outcome.kind === "not_serving") return h;
  const mk = onlineModelKey(action);
  const ak = onlineActionKey(action);
  const pk = action.providerId;
  const model = decayFail(h.models[mk], now, p.failure.halfLifeMs);
  const gw = decayFail(h.gateways[pk], now, p.failure.halfLifeMs);
  let nextModel: FailStats;
  let nextGw: FailStats;
  if (outcome.kind === "ok") {
    nextModel = { ...model, ok: model.ok + 1, n: model.n + 1 };
    nextGw = { ...gw, ok: gw.ok + 1, n: gw.n + 1 };
  } else if (outcome.scope === "gateway") {
    // The base URL was not reached: the provider is charged, the model only counts an observation.
    nextModel = { ...model, n: model.n + 1 };
    nextGw = { ...gw, fail: gw.fail + 1, n: gw.n + 1 };
  } else {
    nextModel = { ...model, fail: model.fail + 1, n: model.n + 1 };
    nextGw = { ...gw, ok: gw.ok + 1, n: gw.n + 1 }; // the provider answered
  }
  let ttft = h.ttft;
  let total = h.total;
  const valid = (x: number | undefined): x is number => typeof x === "number" && Number.isFinite(x) && x > 0;
  if (outcome.kind === "ok") {
    if (valid(timing.ttftMs)) ttft = Object.freeze({ ...ttft, [ak]: addLat(decayLat(ttft[ak], now, p.latency.halfLifeMs), Math.log(timing.ttftMs)) });
    if (valid(timing.totalMs)) total = Object.freeze({ ...total, [ak]: addLat(decayLat(total[ak], now, p.latency.halfLifeMs), Math.log(timing.totalMs)) });
  } else if (valid(timing.ttftMs)) {
    // A failure after first progress still measured the time to first progress.
    ttft = Object.freeze({ ...ttft, [ak]: addLat(decayLat(ttft[ak], now, p.latency.halfLifeMs), Math.log(timing.ttftMs)) });
  }
  return Object.freeze({
    ...h,
    models: Object.freeze({ ...h.models, [mk]: Object.freeze(nextModel) }),
    gateways: Object.freeze({ ...h.gateways, [pk]: Object.freeze(nextGw) }),
    ttft, total,
  });
}

// ------------------------------------------------------------------ math

const LANCZOS = [676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
export function logGamma(x: number): number {
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  const z = x - 1;
  let s = 0.99999999999980993;
  for (let i = 0; i < LANCZOS.length; i += 1) s += LANCZOS[i]! / (z + i + 1);
  const t = z + LANCZOS.length - 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(s);
}

function betacf(a: number, b: number, x: number): number {
  const EPS = 1e-14;
  const FPMIN = 1e-300;
  let c = 1;
  let d = 1 - ((a + b) * x) / (a + 1);
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 300; m += 1) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((a + m2 - 1) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d; h *= d * c;
    aa = (-(a + m) * (a + b + m) * x) / ((a + m2) * (a + m2 + 1));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}

/** Regularized incomplete beta I_x(a, b). */
export function incBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2) ? (bt * betacf(a, b, x)) / a : 1 - (bt * betacf(b, a, 1 - x)) / b;
}

/** Student-t CDF with ν degrees of freedom. */
export function studentTCdf(t: number, nu: number): number {
  const tail = 0.5 * incBeta(nu / (nu + t * t), nu / 2, 0.5);
  return t >= 0 ? 1 - tail : tail;
}

export function studentTInv(q: number, nu: number): number {
  let lo = -1e6;
  let hi = 1e6;
  for (let i = 0; i < 200; i += 1) {
    const mid = (lo + hi) / 2;
    if (studentTCdf(mid, nu) < q) lo = mid; else hi = mid;
    if (hi - lo < 1e-10) break;
  }
  return (lo + hi) / 2;
}

/** Standard normal CDF (Abramowitz–Stegun 7.1.26 erf, |error| < 1.5e-7). */
export function normalCdf(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

/** NIG posterior of ln(ms) for one key. */
export interface NigPosterior { readonly mu: number; readonly kappa: number; readonly alpha: number; readonly beta: number }

const ALPHA0 = 2;

export function nigPosterior(s: LatStats | undefined, priorMs: number, p: ServingOnlineParams): NigPosterior {
  const mu0 = Math.log(priorMs);
  const k0 = p.latency.priorWeight;
  const b0 = p.latency.priorLogSd ** 2 * (ALPHA0 - 1);
  const w = s?.w ?? 0;
  if (s === undefined || w <= 0) return { mu: mu0, kappa: k0, alpha: ALPHA0, beta: b0 };
  const kappa = k0 + w;
  return {
    mu: (k0 * mu0 + w * s.mean) / kappa,
    kappa,
    alpha: ALPHA0 + w / 2,
    beta: b0 + s.m2 / 2 + (k0 * w * (s.mean - mu0) ** 2) / (2 * kappa),
  };
}

/** Posterior predictive (Student-t) of ln(ms): P(ms > d). */
export function predictiveTail(post: NigPosterior, dMs: number): number {
  const nu = 2 * post.alpha;
  const scale = Math.sqrt((post.beta * (post.kappa + 1)) / (post.alpha * post.kappa));
  return 1 - studentTCdf((Math.log(dMs) - post.mu) / scale, nu);
}

/** Posterior predictive quantile of ms. */
export function predictiveQuantile(post: NigPosterior, q: number): number {
  const nu = 2 * post.alpha;
  const scale = Math.sqrt((post.beta * (post.kappa + 1)) / (post.alpha * post.kappa));
  return Math.exp(post.mu + scale * studentTInv(q, nu));
}

// ------------------------------------------------------------------ seeded sampling (Thompson)

/** splitmix32-style PRNG keyed on (seed, index): one independent stream per draw index. */
export function prng(seed: number, index: number): () => number {
  let s = (Math.imul(seed | 0, 0x9e3779b1) ^ Math.imul(index + 1, 0x85ebca6b)) >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normalDraw(rand: () => number): number {
  const u = Math.max(rand(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

/** Gamma(shape, 1) by Marsaglia–Tsang. */
export function gammaDraw(shape: number, rand: () => number): number {
  if (shape < 1) return gammaDraw(shape + 1, rand) * Math.max(rand(), 1e-12) ** (1 / shape);
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x: number;
    let v: number;
    do { x = normalDraw(rand); v = 1 + c * x; } while (v <= 0);
    v = v * v * v;
    const u = Math.max(rand(), 1e-12);
    if (Math.log(u) < 0.5 * x * x + d - d * v + d * Math.log(v)) return d * v;
  }
}

const betaDraw = (a: number, b: number, rand: () => number): number => {
  const x = gammaDraw(a, rand);
  return x / (x + gammaDraw(b, rand));
};

// ------------------------------------------------------------------ estimates

export interface OnlineEstimate {
  readonly action: string;
  /** model n ≥ minObservations (failure / total-latency estimates replace the priors). */
  readonly trusted: boolean;
  readonly pFail: number;
  readonly pLate: number;
  readonly pBad: number;
  readonly nModel: number;
  readonly nTotal: number;
  readonly nTtft: number;
}

function failAlphaBeta(s: FailStats | undefined, now: number, p: ServingOnlineParams, trusted: boolean): readonly [number, number] {
  const a0 = p.failure.priorMean * p.failure.priorWeight;
  const b0 = (1 - p.failure.priorMean) * p.failure.priorWeight;
  if (!trusted || s === undefined) return [a0, b0];
  const d = decayFail(s, now, p.failure.halfLifeMs);
  return [a0 + d.fail, b0 + d.ok];
}

function latStats(s: LatStats | undefined, now: number, p: ServingOnlineParams): LatStats | undefined {
  return s === undefined ? undefined : decayLat(s, now, p.latency.halfLifeMs);
}

/** Posterior expected P(fail), P(late), P(bad) of `action` at `now` (priors where a key is not yet trusted). */
export function estimateOnline(h: OnlineHealth, action: ExactAction, now: number, p: ServingOnlineParams): OnlineEstimate {
  const m = h.models[onlineModelKey(action)];
  const g = h.gateways[action.providerId];
  const tot = h.total[onlineActionKey(action)];
  const nModel = m?.n ?? 0;
  const trusted = nModel >= p.minObservations;
  const [ma, mb] = failAlphaBeta(m, now, p, trusted);
  const [ga, gb] = failAlphaBeta(g, now, p, (g?.n ?? 0) >= p.minObservations);
  const pFail = 1 - (1 - ma / (ma + mb)) * (1 - ga / (ga + gb));
  const latTrusted = (tot?.n ?? 0) >= p.minObservations;
  const pLate = predictiveTail(nigPosterior(latTrusted ? latStats(tot, now, p) : undefined, p.latency.priorTotalMs, p), p.lateAfterMs);
  return { action: onlineActionKey(action), trusted, pFail, pLate, pBad: pFail + (1 - pFail) * pLate, nModel, nTotal: tot?.n ?? 0, nTtft: h.ttft[onlineActionKey(action)]?.n ?? 0 };
}

/** One Thompson draw of P(bad): Beta draws for the failure rates, an NIG draw of (μ, σ²) for the latency tail. */
export function sampleBad(h: OnlineHealth, action: ExactAction, now: number, p: ServingOnlineParams, rand: () => number): number {
  const m = h.models[onlineModelKey(action)];
  const g = h.gateways[action.providerId];
  const tot = h.total[onlineActionKey(action)];
  const [ma, mb] = failAlphaBeta(m, now, p, (m?.n ?? 0) >= p.minObservations);
  const [ga, gb] = failAlphaBeta(g, now, p, (g?.n ?? 0) >= p.minObservations);
  const pFail = 1 - (1 - betaDraw(ma, mb, rand)) * (1 - betaDraw(ga, gb, rand));
  const post = nigPosterior((tot?.n ?? 0) >= p.minObservations ? latStats(tot, now, p) : undefined, p.latency.priorTotalMs, p);
  const sigma2 = post.beta / gammaDraw(post.alpha, rand);
  const mu = post.mu + Math.sqrt(sigma2 / post.kappa) * normalDraw(rand);
  const pLate = 1 - normalCdf((Math.log(p.lateAfterMs) - mu) / Math.sqrt(sigma2));
  return pFail + (1 - pFail) * pLate;
}

/** Model posterior mean P(fail) when trusted (breaker rule), else null. */
export function modelFailProbability(h: OnlineHealth, action: ExactAction, now: number, p: ServingOnlineParams): number | null {
  const m = h.models[onlineModelKey(action)];
  if ((m?.n ?? 0) < p.minObservations) return null;
  const [a, b] = failAlphaBeta(m, now, p, true);
  return a / (a + b);
}

/** Breaker rule (c): open the model breaker on this failure when its trusted posterior mean P(fail) reaches the threshold. */
export function shouldOpenOnFailRate(h: OnlineHealth, action: ExactAction, outcome: ServingOutcome, now: number, p: ServingOnlineParams): boolean {
  if (p.breakerOpenFailProbability === null || outcome.kind !== "failure" || outcome.scope !== "model") return false;
  const pf = modelFailProbability(h, action, now, p);
  return pf !== null && pf >= p.breakerOpenFailProbability;
}

/** Use (b): per-model stall deadline from the TTFT posterior predictive; null when off or not yet trusted. */
export function onlineDeadlineMs(h: OnlineHealth, action: ExactAction, now: number, p: ServingOnlineParams): number | null {
  if (p.deadline === null) return null;
  const s = h.ttft[onlineActionKey(action)];
  if ((s?.n ?? 0) < p.minObservations) return null;
  const q = predictiveQuantile(nigPosterior(latStats(s, now, p), p.latency.priorTtftMs, p), p.deadline.quantile);
  return Math.round(Math.min(p.deadline.maxMs, Math.max(p.deadline.minMs, q * p.deadline.factor)));
}

/** Scores of a band reordering: P(bad) per action (expected value, or one Thompson draw per candidate). */
export interface BandScorer {
  readonly rankBand: number;
  readonly score: (action: ExactAction) => number;
}

/**
 * A scorer for one decision. Thompson mode draws from the PRNG stream `draws` (one stream per decision) and returns the
 * advanced state; expected mode leaves the state unchanged. `scored` collects the estimates used (for the row).
 */
export function bandScorer(h: OnlineHealth, now: number, p: ServingOnlineParams): { readonly scorer: BandScorer; readonly scored: Map<string, OnlineEstimate & { readonly score: number }>; readonly next: () => OnlineHealth } {
  const scored = new Map<string, OnlineEstimate & { readonly score: number }>();
  const rand = prng(p.seed, h.draws);
  let used = false;
  const score = (action: ExactAction): number => {
    const k = onlineActionKey(action);
    const hit = scored.get(k);
    if (hit !== undefined) return hit.score;
    const e = estimateOnline(h, action, now, p);
    let s = e.pBad;
    if (p.order === "thompson") { s = sampleBad(h, action, now, p, rand); used = true; }
    scored.set(k, { ...e, score: s });
    return s;
  };
  return { scorer: { rankBand: p.rankBand, score }, scored, next: () => (used ? Object.freeze({ ...h, draws: h.draws + 1 }) : h) };
}

const r4 = (x: number): number => Math.round(x * 1e4) / 1e4;

/** Redacted snapshot of the estimates used by a decision (decision-row `health.online`). */
export function onlineRowSnapshot(
  p: ServingOnlineParams, scored: ReadonlyMap<string, OnlineEstimate & { readonly score: number }>, extra: { readonly from?: OnlineEstimate; readonly deadlineMs?: number | null; readonly draw?: number } = {},
): Record<string, ServingJsonValue> {
  const est = (e: OnlineEstimate & { score?: number }) => ({
    trusted: e.trusted, pFail: r4(e.pFail), pLate: r4(e.pLate), pBad: r4(e.pBad), nModel: e.nModel, nTotal: e.nTotal, nTtft: e.nTtft,
    ...(e.score === undefined ? {} : { score: r4(e.score) }),
  });
  return {
    order: p.order, seed: p.seed, rankBand: p.rankBand, minObservations: p.minObservations, lateAfterMs: p.lateAfterMs,
    ...(extra.draw === undefined ? {} : { draw: extra.draw }),
    ...(extra.deadlineMs === undefined ? {} : { deadlineMs: extra.deadlineMs }),
    ...(extra.from === undefined ? {} : { from: { action: extra.from.action, ...est(extra.from) } }),
    candidates: Object.fromEntries([...scored.entries()].map(([k, e]) => [k, est(e)])),
  };
}

// ------------------------------------------------------------------ snapshot (de)serialization (I/O in serving-online-store.ts)

export function snapshotJson(h: OnlineHealth, savedAtMs: number): Record<string, unknown> {
  return { schema: SERVING_HEALTH_SNAPSHOT_SCHEMA, savedAtMs, models: h.models, gateways: h.gateways, ttft: h.ttft, total: h.total, draws: h.draws };
}

const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
function parseRecord<T>(raw: unknown, ok: (v: Record<string, unknown>) => boolean): Readonly<Record<string, T>> | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== "object" || v === null || !ok(v as Record<string, unknown>)) return null;
    out[k] = Object.freeze({ ...(v as object) }) as T;
  }
  return Object.freeze(out);
}

/** Parse a snapshot; null when it is not a valid v1 snapshot (the caller starts fresh). */
export function parseSnapshot(raw: unknown): OnlineHealth | null {
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (o.schema !== SERVING_HEALTH_SNAPSHOT_SCHEMA) return null;
  const isFail = (v: Record<string, unknown>) => finite(v.fail) && finite(v.ok) && finite(v.n) && finite(v.atMs) && (v.fail as number) >= 0 && (v.ok as number) >= 0;
  const isLat = (v: Record<string, unknown>) => finite(v.w) && finite(v.mean) && finite(v.m2) && finite(v.n) && finite(v.atMs) && (v.w as number) >= 0 && (v.m2 as number) >= 0;
  const models = parseRecord<FailStats>(o.models, isFail);
  const gateways = parseRecord<FailStats>(o.gateways, isFail);
  const ttft = parseRecord<LatStats>(o.ttft, isLat);
  const total = parseRecord<LatStats>(o.total, isLat);
  if (models === null || gateways === null || ttft === null || total === null || !finite(o.draws)) return null;
  return Object.freeze({ models, gateways, ttft, total, draws: o.draws });
}
