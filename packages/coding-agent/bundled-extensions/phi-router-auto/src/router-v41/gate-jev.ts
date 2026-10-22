/**
 * OWNER: gate builder. Jev helpers for the v4.1 commit gate: concern scoring and the Clopper–Pearson threshold
 * rule, ported from scripts/jev-checker-screen.ts (`concernOf`) and scripts/jev-checker-e3.ts (`cpUpper`,
 * `cpMaxFires`, `fitThresholdCP`) so src never imports scripts; plus the router deadline around a client call.
 */

import { JevEgressRefused, type JevAnswer, type JevCallResult, type JevClient, type JevQuestionSet, type PublicBenchmarkState } from "../layers/jev/client.ts";

/** Concern in [0,1] of one noul answer: concernOn "true" → noul, "false" → 1 − noul; anything else → null. */
export function concernOf(concernOn: "true" | "false", a: JevAnswer | undefined): number | null {
  if (a === undefined || a.type !== "noul") return null;
  return concernOn === "true" ? a.noul : 1 - a.noul;
}

function binomCdf(k: number, n: number, p: number): number {
  if (p <= 0) return 1;
  if (p >= 1) return k >= n ? 1 : 0;
  let logPmf = n * Math.log1p(-p);
  const r = Math.log(p) - Math.log1p(-p);
  let s = Math.exp(logPmf);
  for (let i = 1; i <= k; i++) {
    logPmf += Math.log(n - i + 1) - Math.log(i) + r;
    s += Math.exp(logPmf);
  }
  return Math.min(1, s);
}

/** One-sided (1 − alpha) Clopper–Pearson upper bound for k successes in n (NaN for n = 0). */
export function cpUpper(k: number, n: number, alpha = 0.05): number {
  if (n === 0) return Number.NaN;
  if (k >= n) return 1;
  let lo = k / n;
  let hi = 1;
  for (let it = 0; it < 60; it++) {
    const mid = (lo + hi) / 2;
    if (binomCdf(k, n, mid) > alpha) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Largest k with cpUpper(k, n) ≤ bound (−1 if none). */
export function cpMaxFires(n: number, bound = 0.1): number {
  let k = -1;
  while (k + 1 < n && cpUpper(k + 1, n) <= bound) k += 1;
  return k;
}

/**
 * §10 CP rule over per-cell maximum scores of negative (passing) cells: the smallest t among {0} ∪ observed maxima
 * such that the CP95 upper bound of the fire rate (cells with max > t) is ≤ bound. Null for no cells.
 */
export function fitThresholdCP(negativeCellMaxima: readonly number[], bound = 0.1): number | null {
  if (negativeCellMaxima.length === 0) return null;
  const kMax = cpMaxFires(negativeCellMaxima.length, bound);
  const cands = [...new Set(negativeCellMaxima.filter(Number.isFinite))].sort((a, b) => a - b);
  for (const t of [0, ...cands]) if (negativeCellMaxima.filter((m) => m > t).length <= kMax) return t;
  return cands.at(-1) ?? 0;
}

export type DeadlineCallResult =
  | { readonly kind: "result"; readonly result: JevCallResult }
  | { readonly kind: "deadline"; readonly latencyMs: number }
  | { readonly kind: "egress_refused"; readonly latencyMs: number }
  /** The client threw something other than an egress refusal (no usable result). */
  | { readonly kind: "threw"; readonly latencyMs: number; readonly name: string };

/**
 * One `client.ask` raced against a hard deadline over the WHOLE call (retries and backoff included; the client's own
 * per-attempt timeout is 20 s). The in-flight request is not cancelled (the client takes no signal); its late result
 * is dropped and not used for control.
 */
export async function askWithDeadline(
  client: JevClient,
  state: PublicBenchmarkState,
  questions: JevQuestionSet,
  deadlineMs: number,
  now: () => number,
): Promise<DeadlineCallResult> {
  const started = now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"deadline">((resolve) => {
    timer = setTimeout(() => resolve("deadline"), deadlineMs);
  });
  const call = client.ask(state, questions).then(
    (result) => ({ kind: "result" as const, result }),
    (error: unknown) => error instanceof JevEgressRefused
      ? { kind: "egress_refused" as const, latencyMs: now() - started }
      : { kind: "threw" as const, latencyMs: now() - started, name: String((error as { name?: unknown })?.name ?? "Error") },
  );
  try {
    const winner = await Promise.race([call, deadline]);
    return winner === "deadline" ? { kind: "deadline", latencyMs: now() - started } : winner;
  } finally {
    clearTimeout(timer);
  }
}
