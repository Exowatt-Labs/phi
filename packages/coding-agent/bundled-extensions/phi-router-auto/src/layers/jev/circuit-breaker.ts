/**
 * Jev circuit breaker (router-v5 `serving`: LiteLLM-style timeout + breaker). Wraps a JevClient:
 *  - closed: calls pass through; `failureThreshold` consecutive transient failures (timeout, network, 429/529 after
 *    retries, other HTTP errors, malformed responses, or a call still pending after `slowCallMs`) open the breaker;
 *    a success resets the streak; non-transient failures (unauthorized, invalid_request) neither count nor reset.
 *  - open: every call short-circuits with failure `circuit_open` (no request, attempts 0) until `cooldownMs` elapsed.
 *    Each role then takes its existing unusable-answer path (gate → timeout flag, start tier → fallback tier,
 *    trajectory → unavailable step, pre-finish / obligations → no flag); the decision row's JevCallLog.outcome
 *    `circuit_open` is the reason code.
 *  - half-open: after the cooldown exactly one probe goes through (concurrent calls short-circuit); success closes,
 *    a transient failure re-opens for a fresh cooldown.
 * The egress guard runs first in every state. Process-local; no I/O.
 *
 * Call site: wherever the extension builds its Jev client (`withCircuitBreaker(createJevClient(…), params.jev.circuitBreaker)`).
 */
import { questionSetDigest, type JevCallResult, type JevClient, type JevFailureKind, type JevQuestionSet } from "./client.ts";
import { asJevState, JevEgressRefused, type JevStateValue, type PublicBenchmarkState } from "./public-state.ts";

export interface JevCircuitBreakerConfig {
  readonly failureThreshold: number;
  readonly cooldownMs: number;
  /** A call still unresolved after this many ms counts as a failure immediately (null = only completed results count). */
  readonly slowCallMs: number | null;
}

export const DEFAULT_JEV_CIRCUIT_BREAKER: JevCircuitBreakerConfig = Object.freeze({ failureThreshold: 3, cooldownMs: 60_000, slowCallMs: null });

/** Failure kinds that count toward opening (transient / service-side). */
export const BREAKER_COUNTED_FAILURES: readonly JevFailureKind[] = Object.freeze(["timeout", "network", "rate_limited", "overloaded", "http_error", "malformed_response"]);

export type BreakerStateName = "closed" | "open" | "half_open";

export interface BreakerSnapshot {
  readonly state: BreakerStateName;
  readonly consecutiveFailures: number;
  /** Time the breaker last opened; null when it never opened. */
  readonly openedAtMs: number | null;
  readonly lastFailure: JevFailureKind | "slow" | null;
  readonly opens: number;
  readonly shortCircuited: number;
}

export interface JevCircuitBreaker {
  snapshot(): BreakerSnapshot;
}

export type CircuitBreakingJevClient = JevClient & { readonly breaker: JevCircuitBreaker };

export interface CircuitBreakerOptions extends Partial<JevCircuitBreakerConfig> {
  readonly now?: () => number;
}

export function withCircuitBreaker(client: JevClient, options: CircuitBreakerOptions = {}): CircuitBreakingJevClient {
  const cfg: JevCircuitBreakerConfig = {
    failureThreshold: options.failureThreshold ?? DEFAULT_JEV_CIRCUIT_BREAKER.failureThreshold,
    cooldownMs: options.cooldownMs ?? DEFAULT_JEV_CIRCUIT_BREAKER.cooldownMs,
    slowCallMs: options.slowCallMs ?? DEFAULT_JEV_CIRCUIT_BREAKER.slowCallMs,
  };
  if (!Number.isInteger(cfg.failureThreshold) || cfg.failureThreshold < 1) throw new TypeError("circuit breaker failureThreshold must be an integer >= 1");
  if (!Number.isFinite(cfg.cooldownMs) || cfg.cooldownMs < 0) throw new TypeError("circuit breaker cooldownMs must be >= 0");
  const now = options.now ?? Date.now;
  let state: BreakerStateName = "closed";
  let failures = 0;
  let openedAtMs: number | null = null;
  let lastFailure: BreakerSnapshot["lastFailure"] = null;
  let opens = 0;
  let shortCircuited = 0;
  let probeInFlight = false;

  const open = () => {
    state = "open";
    openedAtMs = now();
    opens += 1;
    failures = 0;
  };
  const onFailure = (kind: JevFailureKind | "slow", probe: boolean) => {
    lastFailure = kind;
    if (probe || state === "half_open") { open(); return; }
    if (state !== "closed") return;
    failures += 1;
    if (failures >= cfg.failureThreshold) open();
  };
  const onSuccess = (probe: boolean) => {
    if (probe || state === "half_open" || state === "closed") { state = "closed"; failures = 0; }
  };

  const shortCircuit = (st: PublicBenchmarkState, questions: JevQuestionSet, why: string): JevCallResult => {
    shortCircuited += 1;
    const t = now();
    return {
      ok: false, failure: "circuit_open", detail: why,
      provenance: {
        endpoint: client.endpoint, requestedModel: client.model, returnedModel: null, questionSetDigest: questionSetDigest(questions),
        inputDigest: st.inputDigest, source: st.source, itemId: st.itemId, usage: null, latencyMs: 0, httpStatus: null, attempts: 0,
        outcome: "circuit_open", startedAt: new Date(t).toISOString(),
      },
    };
  };

  async function ask(input: PublicBenchmarkState | JevStateValue, questions: JevQuestionSet): Promise<JevCallResult> {
    const st = asJevState(input);
    let probe = false;
    if (state === "open") {
      const until = (openedAtMs ?? 0) + cfg.cooldownMs;
      if (now() < until) return shortCircuit(st, questions, `circuit open until ${new Date(until).toISOString()} (last failure ${String(lastFailure)})`);
      state = "half_open";
    }
    if (state === "half_open") {
      if (probeInFlight) return shortCircuit(st, questions, "circuit half-open: probe in flight");
      probeInFlight = true;
      probe = true;
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (cfg.slowCallMs !== null) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (probe) probeInFlight = false;
        onFailure("slow", probe);
      }, cfg.slowCallMs);
      (timer as { unref?: () => void }).unref?.();
    }
    try {
      const r = await client.ask(st, questions);
      if (!settled) {
        settled = true;
        if (r.ok) onSuccess(probe);
        else if (BREAKER_COUNTED_FAILURES.includes(r.failure)) onFailure(r.failure, probe);
        else if (probe) onSuccess(probe); // the service answered (e.g. 401/422): not an outage
      }
      return r;
    } catch (error) {
      if (!settled) {
        settled = true;
        if (!(error instanceof JevEgressRefused)) onFailure("network", probe);
        else if (probe) state = "open";
      }
      throw error;
    } finally {
      clearTimeout(timer);
      if (probe) probeInFlight = false;
    }
  }

  return {
    model: client.model,
    endpoint: client.endpoint,
    ask,
    breaker: { snapshot: () => Object.freeze({ state, consecutiveFailures: failures, openedAtMs, lastFailure, opens, shortCircuited }) },
  };
}

/** Wrap only when params declare a breaker (`params.jev.circuitBreaker`); otherwise return the client unchanged. */
export function maybeWithCircuitBreaker(client: JevClient, config: JevCircuitBreakerConfig | undefined, now?: () => number): JevClient | CircuitBreakingJevClient {
  return config === undefined ? client : withCircuitBreaker(client, { ...config, ...(now === undefined ? {} : { now }) });
}
