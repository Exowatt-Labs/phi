import type { Digest } from "../../contracts/core.ts";
import { digestOf } from "../../contracts/digest.ts";
import type { TrajectoryPrefixCost } from "./gate.ts";

export const CACHE_PROFILE_REGISTRY_REVISION = "cache-profile-registry/v1" as const;

export type CacheEvidenceKind = "documented" | "observed" | "inferred";

export interface CacheDomainIdentity {
  readonly domainId: string;
  readonly domainVersion: string;
  readonly modelRevision: string | null;
  readonly rendererVersion: string | null;
  readonly tokenizerVersion: string | null;
  readonly toolSchemaDigest: string | null;
  readonly stablePrefixDigest: string | null;
  readonly modalityAdapterState: string | null;
}

export interface CachePricing {
  readonly currency: string;
  readonly perTokens: number;
  readonly uncached: number | null;
  readonly write: number | null;
  readonly read: number | null;
}

export interface CacheProfile {
  readonly profileId: string;
  readonly profileVersion: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly endpointId: string;
  readonly tenantScope: string;
  readonly credentialScope: string;
  readonly capability: {
    readonly explicit: CacheEvidenceKind | "unknown";
    readonly automatic: CacheEvidenceKind | "unknown";
  };
  readonly domain: CacheDomainIdentity;
  readonly minimumEligiblePrefixTokens: number | null;
  readonly ttlMs: number | null;
  readonly pricing: CachePricing;
  readonly evidence: { readonly kind: CacheEvidenceKind; readonly source: string; readonly observedAt: string };
}

export interface CacheProfileLookup {
  readonly providerId: string;
  readonly modelId: string;
  readonly endpointId: string;
  readonly tenantScope: string;
  readonly credentialScope: string;
}

function lookupKey(value: CacheProfileLookup): string {
  return JSON.stringify([value.providerId, value.modelId, value.endpointId, value.tenantScope, value.credentialScope]);
}

export interface CacheProfileRegistry {
  readonly registryVersion: string;
  readonly registryDigest: Digest;
  readonly profiles: readonly CacheProfile[];
  lookup(key: CacheProfileLookup): CacheProfile | null;
}

function validatePricing(pricing: CachePricing): void {
  if (pricing.perTokens <= 0 || !Number.isFinite(pricing.perTokens)) {
    throw new RangeError("cache pricing perTokens must be positive and finite");
  }
  for (const [category, tariff] of [
    ["uncached", pricing.uncached],
    ["write", pricing.write],
    ["read", pricing.read],
  ] as const) {
    if (tariff !== null && (!Number.isFinite(tariff) || tariff < 0)) {
      throw new RangeError(`cache pricing ${category} must be null or a non-negative finite number`);
    }
  }
}

export function createCacheProfileRegistry(registryVersion: string, profiles: readonly CacheProfile[]): CacheProfileRegistry {
  if (registryVersion.length === 0) throw new TypeError("cache registry version is required");
  const entries = new Map<string, CacheProfile>();
  for (const profile of profiles) {
    if (profile.profileId.length === 0 || profile.profileVersion.length === 0) {
      throw new TypeError("cache profile id and version are required");
    }
    validatePricing(profile.pricing);
    const key = lookupKey(profile);
    if (entries.has(key)) throw new TypeError(`duplicate cache profile domain: ${key}`);
    entries.set(key, profile);
  }
  const frozen = Object.freeze([...profiles]);
  return Object.freeze({
    registryVersion,
    registryDigest: digestOf({ registryVersion, profiles: frozen }),
    profiles: frozen,
    lookup(key: CacheProfileLookup): CacheProfile | null {
      return entries.get(lookupKey(key)) ?? null;
    },
  });
}

export type CacheDomainComparison =
  | { readonly state: "same" }
  | { readonly state: "different"; readonly differingFields: readonly string[] }
  | { readonly state: "unknown"; readonly unknownFields: readonly string[] };

const DOMAIN_FIELDS: readonly (keyof CacheDomainIdentity)[] = [
  "domainId", "domainVersion", "modelRevision", "rendererVersion", "tokenizerVersion",
  "toolSchemaDigest", "stablePrefixDigest", "modalityAdapterState",
];

/** Unknown rendering/domain identifiers never produce a warm-cache credit. */
export function compareCacheDomains(left: CacheDomainIdentity, right: CacheDomainIdentity): CacheDomainComparison {
  const different: string[] = [];
  const unknown: string[] = [];
  for (const field of DOMAIN_FIELDS) {
    const a = left[field];
    const b = right[field];
    if (a === null || b === null) {
      if (a !== b || a === null) unknown.push(field);
    } else if (a !== b) {
      different.push(field);
    }
  }
  if (different.length > 0) return { state: "different", differingFields: different };
  if (unknown.length > 0) return { state: "unknown", unknownFields: unknown };
  return { state: "same" };
}

export interface PrefixBuckets {
  readonly ordinaryInput: number | null;
  readonly cacheWrite: number | null;
  readonly cacheRead: number | null;
  /** Must come from a normalizer that has removed provider subset overlap. */
  readonly disjoint: boolean;
}

export type PrefixCostResult =
  | { readonly state: "known"; readonly currency: string; readonly cost: number }
  | { readonly state: "unknown"; readonly missing: readonly string[] };

function validCount(value: number | null, name: string): void {
  if (value !== null && (!Number.isFinite(value) || value < 0)) {
    throw new RangeError(`${name} must be null or a non-negative finite number`);
  }
}

/** Computes U*p_uncached + W*p_write + R*p_read and nothing else. */
export function computePrefixCost(input: { readonly buckets: PrefixBuckets; readonly pricing: CachePricing }): PrefixCostResult {
  if (!input.buckets.disjoint) throw new TypeError("U/W/R buckets must be declared disjoint after normalization");
  validCount(input.buckets.ordinaryInput, "ordinaryInput");
  validCount(input.buckets.cacheWrite, "cacheWrite");
  validCount(input.buckets.cacheRead, "cacheRead");
  validatePricing(input.pricing);
  const pairs = [
    ["ordinaryInput", input.buckets.ordinaryInput, input.pricing.uncached],
    ["cacheWrite", input.buckets.cacheWrite, input.pricing.write],
    ["cacheRead", input.buckets.cacheRead, input.pricing.read],
  ] as const;
  const missing: string[] = [];
  let total = 0;
  for (const [name, tokens, price] of pairs) {
    if (tokens === null || price === null) missing.push(name);
    else total += tokens * price / input.pricing.perTokens;
  }
  return missing.length > 0 ? { state: "unknown", missing } : { state: "known", currency: input.pricing.currency, cost: total };
}

/**
 * Raw provider-reported usage. `inputIncludes` names the buckets this provider
 * already counts inside `inputTokens` (e.g. cache reads reported as a subset of
 * prompt tokens), so normalization can subtract them instead of double-charging.
 */
export interface ProviderUsageReport {
  readonly inputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly inputIncludes: readonly ("cacheRead" | "cacheWrite")[];
}

export type ProviderUsageNormalization =
  | { readonly state: "known"; readonly buckets: PrefixBuckets }
  | { readonly state: "unknown"; readonly missing: readonly string[] }
  | { readonly state: "inconsistent"; readonly reason: string };

/**
 * Turns provider-style usage into disjoint U/W/R prefix buckets. A category the
 * provider does not expose stays unknown; it is never inferred as zero. Reported
 * subsets of input are removed exactly once so no token is charged twice.
 */
export function normalizeProviderUsage(usage: ProviderUsageReport): ProviderUsageNormalization {
  validCount(usage.inputTokens, "inputTokens");
  validCount(usage.cacheReadTokens, "cacheReadTokens");
  validCount(usage.cacheWriteTokens, "cacheWriteTokens");
  const includes = new Set(usage.inputIncludes);
  const missing: string[] = [];
  if (usage.inputTokens === null) missing.push("inputTokens");
  if (usage.cacheReadTokens === null) missing.push("cacheReadTokens");
  if (usage.cacheWriteTokens === null) missing.push("cacheWriteTokens");
  // A subset bucket that is unknown makes the residual ordinary input unknowable too.
  if (missing.length > 0) return { state: "unknown", missing };
  const input = usage.inputTokens as number;
  const read = usage.cacheReadTokens as number;
  const write = usage.cacheWriteTokens as number;
  const nested = (includes.has("cacheRead") ? read : 0) + (includes.has("cacheWrite") ? write : 0);
  const ordinaryInput = input - nested;
  if (ordinaryInput < 0) {
    return {
      state: "inconsistent",
      reason: `reported subsets (${nested}) exceed input tokens (${input}); partial cache read remains visible`,
    };
  }
  return { state: "known", buckets: { ordinaryInput, cacheWrite: write, cacheRead: read, disjoint: true } };
}

/** One remaining call of a forecast horizon, in prefix/new-input tokens. */
export interface PrefixCallPlan {
  readonly prefixTokens: number | null;
  readonly newInputTokens: number | null;
}

export interface PrefixPathPlan {
  readonly path: "stay" | "switch";
  readonly calls: readonly PrefixCallPlan[];
  /** True when the provider charges an explicit write to seed the new prefix. */
  readonly explicitWriteOnSeed: boolean;
}

export interface PrefixPathBuckets {
  /** Exactly 1 for a switch with remaining calls, always 0 for the stay path. */
  readonly coldPrefills: 0 | 1;
  readonly buckets: PrefixBuckets;
}

/**
 * Accumulates U/W/R over the remaining horizon. The switch path pays the cold
 * prefill of the new prefix on its first call only; later calls read the prefix
 * it seeded. The stay path reads a warm prefix and pays no cold prefill. Work
 * already paid on the incumbent is sunk and is never charged again here as a
 * second "lost cache" penalty.
 */
export function planPrefixBuckets(plan: PrefixPathPlan): PrefixPathBuckets {
  let ordinaryInput: number | null = 0;
  let cacheWrite: number | null = 0;
  let cacheRead: number | null = 0;
  let coldPrefills: 0 | 1 = 0;
  const add = (current: number | null, value: number | null): number | null =>
    current === null || value === null ? null : current + value;
  plan.calls.forEach((call, index) => {
    validCount(call.prefixTokens, "prefixTokens");
    validCount(call.newInputTokens, "newInputTokens");
    const cold = plan.path === "switch" && index === 0;
    if (cold) {
      coldPrefills = 1;
      ordinaryInput = add(ordinaryInput, add(call.prefixTokens, call.newInputTokens));
      if (plan.explicitWriteOnSeed) cacheWrite = add(cacheWrite, call.prefixTokens);
    } else {
      ordinaryInput = add(ordinaryInput, call.newInputTokens);
      cacheRead = add(cacheRead, call.prefixTokens);
    }
  });
  return { coldPrefills, buckets: { ordinaryInput, cacheWrite, cacheRead, disjoint: true } };
}

export type PathPrefixCost =
  | { readonly state: "known"; readonly basis: "gross-nominal"; readonly coldPrefills: 0 | 1; readonly currency: string; readonly cost: number }
  | { readonly state: "unknown"; readonly coldPrefills: 0 | 1; readonly missing: readonly string[] };

/** Gross nominal prefix cost of a path: no credits, discounts, or switch penalty. */
export function computePathPrefixCost(plan: PrefixPathPlan, pricing: CachePricing): PathPrefixCost {
  const planned = planPrefixBuckets(plan);
  const priced = computePrefixCost({ buckets: planned.buckets, pricing });
  return priced.state === "known"
    ? { state: "known", basis: "gross-nominal", coldPrefills: planned.coldPrefills, currency: priced.currency, cost: priced.cost }
    : { state: "unknown", coldPrefills: planned.coldPrefills, missing: priced.missing };
}

export interface PrefixCostInput {
  /** Exactly one cold prefill on the switch path, zero on the stay path. */
  readonly coldPrefills: 0 | 1;
  readonly basis: "gross-nominal";
  readonly cost: TrajectoryPrefixCost;
}

function prefixAmount(tokens: number | null, price: number | null, perTokens: number, msPerToken: number | null) {
  const usd = tokens === null || price === null ? null : tokens * price / perTokens;
  const ms = tokens === null || msPerToken === null ? null : tokens * msPerToken;
  return { usd, ms, usdUncertainty: 0, msUncertainty: 0 } as const;
}

/**
 * Builds the U/W/R cost input the continuity gate consumes for one path. Unknown
 * token or tariff categories stay `null` (unknown), never 0, and nothing beyond
 * the three disjoint prefix buckets is charged — no lost-cache surcharge.
 */
export function buildPrefixCostInput(
  plan: PrefixPathPlan,
  pricing: CachePricing,
  latency: { readonly uncachedMsPerToken: number | null; readonly writeMsPerToken: number | null; readonly readMsPerToken: number | null } = {
    uncachedMsPerToken: null, writeMsPerToken: null, readMsPerToken: null,
  },
): PrefixCostInput {
  validatePricing(pricing);
  const planned = planPrefixBuckets(plan);
  return {
    coldPrefills: planned.coldPrefills,
    basis: "gross-nominal",
    cost: {
      uncachedPrefill: prefixAmount(planned.buckets.ordinaryInput, pricing.uncached, pricing.perTokens, latency.uncachedMsPerToken),
      cacheWrite: prefixAmount(planned.buckets.cacheWrite, pricing.write, pricing.perTokens, latency.writeMsPerToken),
      cacheRead: prefixAmount(planned.buckets.cacheRead, pricing.read, pricing.perTokens, latency.readMsPerToken),
    },
  };
}

export interface CacheSurvivalObservation {
  readonly gapMs: number;
  readonly outcome: "hit" | "miss" | "ambiguous";
  readonly evidence: "observed_cache_usage" | "authoritative_cache_event" | "session_label" | "inferred";
}

export type CacheSurvivalEstimate =
  | { readonly state: "unknown"; readonly reason: string; readonly ignored: number }
  | {
      readonly state: "estimated";
      readonly gapMs: number;
      readonly survival: number;
      readonly support: number;
      readonly hits: number;
      readonly misses: number;
      readonly ignored: number;
      readonly maxObservedHitGapMs: number | null;
    };

/**
 * Empirical observed-reuse rate. Session affinity labels and ambiguous events
 * are not cache labels and are excluded rather than converted to hits.
 */
export function estimateObservedSurvival(gapMs: number, observations: readonly CacheSurvivalObservation[]): CacheSurvivalEstimate {
  if (!Number.isFinite(gapMs) || gapMs < 0) throw new RangeError("gapMs must be non-negative and finite");
  let hits = 0;
  let misses = 0;
  let ignored = 0;
  let maxObservedHitGapMs: number | null = null;
  for (const observation of observations) {
    if (!Number.isFinite(observation.gapMs) || observation.gapMs < 0) throw new RangeError("observed gap must be non-negative and finite");
    const observed = observation.evidence === "observed_cache_usage" || observation.evidence === "authoritative_cache_event";
    if (observed && observation.outcome === "hit") {
      maxObservedHitGapMs = Math.max(maxObservedHitGapMs ?? 0, observation.gapMs);
    }
    if (!observed || observation.outcome === "ambiguous" || observation.gapMs > gapMs) {
      ignored += 1;
      continue;
    }
    if (observation.outcome === "hit") {
      hits += 1;
    } else {
      misses += 1;
    }
  }
  const support = hits + misses;
  if (support === 0) return { state: "unknown", reason: "no observed cache outcomes at or below requested gap", ignored };
  return { state: "estimated", gapMs, survival: hits / support, support, hits, misses, ignored, maxObservedHitGapMs };
}
