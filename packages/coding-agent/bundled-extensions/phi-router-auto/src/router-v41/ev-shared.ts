/**
 * The EV-switching arithmetic other modules reuse without the EV gate itself: action spec strings, Wilson / Newcombe
 * intervals, per-call price, provider family of a gateway backend and the prompt-cache TTL lookup. A leaf (type-only
 * imports) so router v7 code can price a call and read a cache TTL without loading ev-switching.ts, which re-exports
 * every name.
 */

import type { ExactAction } from "../contracts/core.ts";
import type { EvParams, PriceTier } from "./ev-switching.ts";

/** TTL used when the target's provider family is unknown or has no declared TTL: the conservative 5 minutes. */
export const CACHE_TTL_UNKNOWN_FAMILY_MS = 300_000;

export const specOf = (a: ExactAction): string => `${a.providerId}/${a.modelId}@${a.effort}`;

// ---------------------------------------------------------------- intervals

/** Wilson score interval of k/n at z. */
export function wilson(k: number, n: number, z: number): { readonly p: number; readonly lo: number; readonly hi: number } {
  if (n <= 0) return { p: Number.NaN, lo: 0, hi: 1 };
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return { p, lo: Math.max(0, c - h), hi: Math.min(1, c + h) };
}

/** Newcombe hybrid score interval of p1 − p2 (independent samples). */
export function newcombeDiff(k1: number, n1: number, k2: number, n2: number, z: number): { readonly d: number; readonly lo: number; readonly hi: number } {
  const a = wilson(k1, n1, z), b = wilson(k2, n2, z);
  const d = a.p - b.p;
  return { d, lo: d - Math.sqrt((a.p - a.lo) ** 2 + (b.hi - b.p) ** 2), hi: d + Math.sqrt((a.hi - a.p) ** 2 + (b.p - b.lo) ** 2) };
}

// ---------------------------------------------------------------- pricing and cache TTL

export function perCallUsd(price: PriceTier, contextTokens: number, outputTokens: number, freshTokens: number | null): number {
  return (contextTokens * price.cacheRead + outputTokens * price.output + (freshTokens ?? 0) * price.cacheWrite) / 1_000_000;
}

/**
 * Provider family of a gateway backend id: the one declared family that appears as a whole `/`- or `.`-delimited token
 * (bedrock_mantle/openai.gpt-6.1-sol, bedrock/converse/global.anthropic.claude-opus-5-5, openrouter/openai/gpt-6.1-sol);
 * none or several → null.
 */
export function familyOfBackend(backend: string, families: readonly string[]): string | null {
  const tokens = new Set(backend.split(/[/.]/));
  const hit = families.filter((f) => tokens.has(f));
  return hit.length === 1 ? hit[0]! : null;
}

/**
 * Prompt-cache TTL of `to`'s cache (needs params.warmReturn). `observedBackend` (the gateway backend that served the
 * cached call, when observed) takes precedence over the static `backends` mapping.
 */
export function cacheTtlFor(to: ExactAction, p: EvParams, observedBackend: string | null = null): { readonly ttlMs: number; readonly source: string; readonly family: string | null; readonly backend: string | null } {
  const w = p.warmReturn;
  if (w === undefined) throw new TypeError("cacheTtlFor needs params.warmReturn");
  const c = w.cacheTtl;
  if (c === undefined) return { ttlMs: w.windowMs, source: "params.v6.ev.warmReturn.windowMs (no cacheTtl: one window for every model)", family: null, backend: null };
  const key = `${to.providerId}/${to.modelId}`;
  const unknown = (why: string, backend: string | null = null) => ({ ttlMs: CACHE_TTL_UNKNOWN_FAMILY_MS, source: `unknown family → conservative ${CACHE_TTL_UNKNOWN_FAMILY_MS} ms (${why})`, family: null, backend });
  const observed = observedBackend !== null && observedBackend !== "";
  const backends = observed ? [observedBackend!] : c.backends[key];
  if (backends === undefined) return unknown(`no gateway backend mapping for ${key}`);
  const joined = backends.join(",");
  const via = observed ? "observed gateway backend" : "gateway backend";
  const fams = [...new Set(backends.map((b) => familyOfBackend(b, Object.keys(c.familyTtlMs))))];
  if (fams.length !== 1 || fams[0] === null) return unknown(`${via} of ${key} names no single declared family: ${joined}`, joined);
  const family = fams[0]!, ttl = c.familyTtlMs[family]!;
  return { ttlMs: ttl, family, backend: joined, source: `params.v6.ev.warmReturn.cacheTtl family ${family} (${via} ${joined})` };
}
