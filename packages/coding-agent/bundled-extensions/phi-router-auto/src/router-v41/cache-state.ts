/**
 * Router v7 cache-state/v1 and v2 (docs/spec/router-v7.md §v7.4): per model line, is the prompt cache warm, cold or unknown.
 * v2 adds one rule (user decision 2026-10-13): the first user message of a fresh session is cold for every model.
 * Pure: the caller passes the last served calls on the line and the prefix invalidations since the last one; every input
 * is returned as evidence. Any internal error → `unknown` (estimator_error); the estimator never throws.
 */

import { CACHE_TTL_UNKNOWN_FAMILY_MS, familyOfBackend } from "./ev-switching.ts";
import { V7_CACHE_FAMILIES, type V7CacheStateRevision, type V7Params } from "./v7-types.ts";

export type CacheState = "warm" | "cold" | "unknown";
export type CacheFamily = (typeof V7_CACHE_FAMILIES)[number];
export const PREFIX_INVALIDATIONS = ["compaction", "compaction_inferred", "system_prompt_changed", "tool_set_changed"] as const;
export type PrefixInvalidation = (typeof PREFIX_INVALIDATIONS)[number];

/** One served main-thread call (Phi usage record); null fields = not recorded. */
export interface ServedCallUsage {
  readonly action: string;
  /** End of the call (message_end), ms epoch. */
  readonly endedAt: number | null;
  readonly input: number | null;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
  /** Served through a gateway fallback route (served identity); `unknown`/null = not observed. */
  readonly gatewayFallback: boolean | "unknown" | null;
  /** Gateway backend observed on the call (x-litellm-model-name), null = not observed. */
  readonly backend: string | null;
}

export interface CacheStateInput {
  readonly params: V7Params["cacheState"];
  readonly now: number;
  /** `<provider>/<model>` of the current action. */
  readonly modelLine: string;
  /** The gateway card's `servedBy` backends of the line (null = not on the card). */
  readonly servedBy: readonly string[] | null;
  /** The last served call on this model line (null = none). */
  readonly lastCall: ServedCallUsage | null;
  /** The served call before it on the same line and prefix (null = none, or a prefix change between the two). */
  readonly priorCall: ServedCallUsage | null;
  readonly invalidationsSinceLastCall: readonly PrefixInvalidation[];
  /** Session facts for the v2 fresh-session rule (absent or null = not evaluated). */
  readonly session?: FreshSessionFact | null;
}

/**
 * v2 fresh-session evidence, taken at the user message: whether it is the session's first, the served main-thread calls of
 * this session so far, and the prior conversation entries on Phi's session branch (assistant and tool-result messages,
 * compaction and branch summaries; null = unreadable). Fresh = first message, 0 served calls, 0 prior entries.
 */
export interface FreshSessionFact {
  readonly firstMessage: boolean;
  readonly servedCallsInSession: number;
  readonly priorConversationEntries: number | null;
  /** Phi's session_start reason (startup | new | resume | fork | reload), logged only. */
  readonly reason: string | null;
}

export type CacheRule =
  | "prefix_invalidation" | "fresh_session" | "no_served_call" | "gateway_fallback" | "missing_usage" | "ttl_expired"
  | "observed_write" | "observed_read" | "two_zero_reads" | "ttl_within" | "no_timestamp" | "estimator_error";

export interface CacheStateResult {
  readonly revision: V7CacheStateRevision;
  readonly state: CacheState;
  readonly rule: CacheRule;
  readonly evidence: {
    readonly modelLine: string;
    readonly invalidations: readonly PrefixInvalidation[];
    readonly idleMs: number | null;
    readonly ttlMs: number | null;
    readonly ttlSource: string;
    readonly family: CacheFamily | null;
    readonly backend: string | null;
    readonly minCacheableInput: number | null;
    readonly lastCall: { readonly input: number | null; readonly cacheRead: number | null; readonly cacheWrite: number | null; readonly gatewayFallback: boolean | "unknown" | null } | null;
    readonly priorCallZero: boolean | null;
    /** The last call read and wrote nothing above the minimum (not cold on its own). */
    readonly singleZeroRead: boolean;
    /** v2: the fresh-session facts used (present only when the caller passed them). */
    readonly session?: FreshSessionFact;
    readonly error?: string;
  };
}

/** Family of the line: the observed backend first, else the card's servedBy (all backends must agree), else null. */
function familyOf(backend: string | null, servedBy: readonly string[] | null): { readonly family: CacheFamily | null; readonly backend: string | null; readonly via: string } {
  const fams = V7_CACHE_FAMILIES as readonly string[];
  if (backend !== null && backend !== "") return { family: familyOfBackend(backend, fams) as CacheFamily | null, backend, via: "observed gateway backend" };
  if (servedBy === null || servedBy.length === 0) return { family: null, backend: null, via: "no card servedBy" };
  const set = new Set(servedBy.map((b) => familyOfBackend(b, fams)));
  return { family: set.size === 1 ? ([...set][0] as CacheFamily | null) : null, backend: servedBy.join(","), via: "card servedBy" };
}

const usageKnown = (c: ServedCallUsage): boolean => c.input !== null && c.cacheRead !== null && c.cacheWrite !== null;

export function estimateCacheState(i: CacheStateInput): CacheStateResult {
  const base = { modelLine: i.modelLine, invalidations: [...i.invalidationsSinceLastCall], idleMs: null, ttlMs: null, ttlSource: "not evaluated", family: null, backend: null,
    minCacheableInput: null, lastCall: null, priorCallZero: null, singleZeroRead: false, ...(i.session == null ? {} : { session: { ...i.session } }) };
  const revision = i.params.revision;
  try {
    const out = (state: CacheState, rule: CacheRule, ev: Partial<CacheStateResult["evidence"]> = {}): CacheStateResult =>
      Object.freeze({ revision, state, rule, evidence: Object.freeze({ ...base, ...ev }) });
    // (c) prefix invalidation: cold for every model.
    if (i.invalidationsSinceLastCall.length > 0) return out("cold", "prefix_invalidation");
    const last = i.lastCall;
    // v2: the first message of a fresh session has no conversation prefix on any model (a new Phi session has its own cache key).
    const s = i.session;
    if (revision === "cache-state/v2" && s != null && s.firstMessage && s.servedCallsInSession === 0 && s.priorConversationEntries === 0) return out("cold", "fresh_session");
    if (last === null) return out("unknown", "no_served_call");
    const lastEv = { input: last.input, cacheRead: last.cacheRead, cacheWrite: last.cacheWrite, gatewayFallback: last.gatewayFallback };
    if (last.gatewayFallback === true) return out("unknown", "gateway_fallback", { lastCall: lastEv });
    if (!usageKnown(last)) return out("unknown", "missing_usage", { lastCall: lastEv });
    // (b) elapsed vs the family TTL (cache-ttl/v1; unknown family → 5 min).
    const fam = familyOf(last.backend, i.servedBy);
    const ttlMs = fam.family === null ? CACHE_TTL_UNKNOWN_FAMILY_MS : i.params.cacheTtl.familyTtlMs[fam.family];
    const ttlSource = fam.family === null ? `unknown family → ${CACHE_TTL_UNKNOWN_FAMILY_MS} ms (${fam.via})` : `${fam.via} family ${fam.family} (${i.params.cacheTtl.revision})`;
    const minIn = fam.family === null ? Math.max(...V7_CACHE_FAMILIES.map((f) => i.params.minCacheableInput[f])) : i.params.minCacheableInput[fam.family];
    const idleMs = last.endedAt === null ? null : Math.max(0, i.now - last.endedAt);
    const isZero = (c: ServedCallUsage | null): boolean => c !== null && c.gatewayFallback !== true && usageKnown(c) && c.cacheRead === 0 && c.cacheWrite === 0 && c.input! > minIn;
    const priorZero = i.priorCall === null ? null : isZero(i.priorCall);
    const ev = { idleMs, ttlMs, ttlSource, family: fam.family, backend: fam.backend, minCacheableInput: minIn, lastCall: lastEv, priorCallZero: priorZero };
    if (idleMs !== null && idleMs > ttlMs) return out("cold", "ttl_expired", ev);
    // (a) observed reads and writes; cold from usage needs two consecutive zero calls on the same prefix.
    if (isZero(last) && priorZero === true) return out("cold", "two_zero_reads", ev);
    if (idleMs === null) return out("unknown", "no_timestamp", { ...ev, singleZeroRead: isZero(last) });
    if (last.cacheWrite! > 0) return out("warm", "observed_write", ev);
    if (last.cacheRead! > 0) return out("warm", "observed_read", ev);
    // A single zero read (or one below the minimum cacheable size) leaves (b)'s verdict: within the TTL.
    return out("warm", "ttl_within", { ...ev, singleZeroRead: isZero(last) });
  } catch (error) {
    return Object.freeze({ revision, state: "unknown", rule: "estimator_error", evidence: Object.freeze({ ...base, error: String((error as Error)?.message ?? error).slice(0, 200) }) });
  }
}
