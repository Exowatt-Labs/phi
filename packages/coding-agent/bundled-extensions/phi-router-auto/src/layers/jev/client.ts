/**
 * Minimal client for the hosted TypeSafe Jev API (SPEC §5): `POST https://api.typesafe.ai/v1/systemone`.
 *
 * Contract verified against https://docs.typesafe.ai/api.md, /models.md and /sdk/javascript RetryPolicy on
 * 2026-10-07 (request `{state, model, questions}`; answers keyed by question id; choice/score answers carry
 * `probabilities` + `confidence`; noul answers carry only `noul`; `usage.{input_tokens,output_tokens}`;
 * errors 401/422/429/529, retry 429/529 with exponential backoff; `model` in the response is the versioned id).
 *
 * Guarantees:
 *  - Input (SPEC §5, 2026-10-10: fully allowed): untagged input is minted by `asJevState` (secret redaction, audit row)
 *    before any network call; a redaction failure or the off switch throws `JevEgressRefused` and nothing is sent.
 *  - Fail closed: a response is accepted only if every requested question has a well-formed answer of the
 *    requested type (option/level keys match, probabilities in [0,1] summing to 1±0.02, confidence in [0,1]).
 *    Partial or malformed answers are never returned.
 *  - Provenance per call: endpoint, requested + returned model id, question-set digest, input digest, usage,
 *    latency, HTTP status, attempts. The API key is never placed in provenance, errors, or logs.
 */
import { resolveJevApiKey } from "./api-key.ts";
import { canonicalJson, digestOf, sha256Hex } from "../../contracts/digest.ts";
import type { Digest } from "../../contracts/core.ts";
import { asJevState, type JevSourceLabel, type JevStateValue, type PublicBenchmarkState } from "./public-state.ts";

export { JevEgressRefused, asJevState, tagJevInput, UNTAGGED_SOURCE, tagPublicBenchmark, tagTau2Trajectory, tagTau2LiveTrajectory, tagTau2LiveFirstUserTurn, isPublicBenchmarkState, PUBLIC_BENCHMARK_SOURCES, TAU2_POLICY_SHA256, TAU2_LIVE_CELL_ENV, TAU2_FIRST_AGENT_MESSAGE, SWEBENCH_CELL_ENV, SWEBENCH_SUBSET_SHA256, SWEBENCH_LIMITS, swebenchCellFromEnv, tagSwebenchIssue, tagSwebenchLiveTrajectory, tagSwebenchPrefinish, APPWORLD_CELL_ENV, APPWORLD_SUBSET_SHA256, appworldCellFromEnv, tagAppworldTask, tagAppworldLiveTrajectory } from "./public-state.ts";
export type { PublicBenchmarkState, PublicBenchmarkSource, JevSourceLabel, JevStateValue, Tau2Domain, Tau2TrajectoryInput, Tau2TrajectoryState, Tau2LiveCellContext, Tau2LiveTrajectoryInput } from "./public-state.ts";

export const JEV_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
export const JEV_DEFAULT_MODEL = "jev-latest";
/** Default request serialization (see JevRequestPresentation). */
export const JEV_DEFAULT_PRESENTATION: JevRequestPresentation = "sorted-keys";
export const JEV_API_KEY_ENV = "TYPESAFE_API_KEY";
/** Documented list price, USD per input token (output free), jev-1.13.0 (docs /models, 2026-10-07). */
export const JEV_USD_PER_INPUT_TOKEN = 0.042 / 1_000_000;

// ---------- questions ----------

export type JevQuestion =
  | { readonly type: "choice"; readonly instructions: string; readonly criteria: Readonly<Record<string, string | null>> }
  | { readonly type: "score"; readonly instructions: string; readonly criteria: readonly string[] }
  | { readonly type: "noul"; readonly instructions: string; readonly criteria?: { readonly true?: string; readonly false?: string } };

export type JevQuestionSet = Readonly<Record<string, JevQuestion>>;

export type CategoricalAnswer =
  | { readonly type: "choice"; readonly semantics: "decision_indicator"; readonly choice: string; readonly probabilities: Readonly<Record<string, number>>; readonly confidence?: never }
  | { readonly type: "score"; readonly semantics: "decision_indicator"; readonly score: number; readonly probabilities: Readonly<Record<string, number>>; readonly confidence?: never }
  | { readonly type: "noul"; readonly semantics: "decision_indicator"; readonly noul: 0 | 1 };

/** Distinct legacy distributions and decision indicators; neither represents calibrated correctness. */
export type LegacyJevAnswer =
  | { readonly type: "choice"; readonly choice: string; readonly probabilities: Readonly<Record<string, number>>; readonly confidence: number; readonly semantics?: "provider_distribution" }
  | { readonly type: "score"; readonly score: number; readonly probabilities: Readonly<Record<string, number>>; readonly confidence: number; readonly semantics?: "provider_distribution" }
  | { readonly type: "noul"; readonly noul: number };
export type JevAnswer = LegacyJevAnswer | CategoricalAnswer;

/** Validate a question set locally (documented limits) and return its digest. Throws on violation. */
export function questionSetDigest(questions: JevQuestionSet): Digest {
  const keys = Object.keys(questions);
  if (keys.length === 0) throw new TypeError("question set is empty");
  for (const [key, q] of Object.entries(questions)) {
    if (typeof q.instructions !== "string" || q.instructions.trim() === "") throw new TypeError(`${key}: empty instructions`);
    if (q.type === "choice") {
      const n = Object.keys(q.criteria).length;
      if (n < 2 || n > 255) throw new TypeError(`${key}: choice needs 2..255 options, got ${n}`);
    } else if (q.type === "score") {
      if (q.criteria.length < 2 || q.criteria.length > 10) throw new TypeError(`${key}: score needs 2..10 levels, got ${q.criteria.length}`);
    } else if (q.type !== "noul") {
      throw new TypeError(`${key}: unknown question type`);
    }
  }
  return digestOf(questions);
}

// ---------- results & provenance ----------

export type JevFailureKind =
  | "unauthorized" // 401
  | "invalid_request" // 422 or other 4xx
  | "rate_limited" // 429 after retries
  | "overloaded" // 529 after retries
  | "http_error" // other non-2xx
  | "timeout"
  | "network"
  | "malformed_response"
  | "refusal"
  | "incomplete"
  | "model_mismatch"
  /** No request sent: the circuit breaker (circuit-breaker.ts) is open or its half-open probe is in flight. */
  | "circuit_open";

/**
 * How the request body is serialized (arXiv 2610.11436: jev-1.13.0 verdicts depend on JSON key order).
 *  - "sorted-keys": canonicalJson of {state, model, questions}: every object's keys sorted recursively, which also
 *    sorts choice options and noul criteria alphabetically (the client's behavior before 2026-10-09).
 *  - "build-order": top-level `model`, `questions`, `state` in that order; each question, option map and state object
 *    keeps the insertion (declared) order its builder gave it. Digests and cache keys stay canonical either way.
 */
export type JevRequestPresentation = "sorted-keys" | "build-order";
export const JEV_REQUEST_PRESENTATIONS: readonly JevRequestPresentation[] = Object.freeze(["sorted-keys", "build-order"]);

/** Exact request body bytes for a presentation (no key: the key travels only in the Authorization header). */
export function jevRequestBody(presentation: JevRequestPresentation, model: string, questions: JevQuestionSet, state: JevStateValue): string {
  if (presentation === "sorted-keys") return canonicalJson({ state, model, questions });
  if (presentation !== "build-order") throw new TypeError(`unknown Jev request presentation ${String(presentation)}`);
  return buildOrderJson({ model, questions, state });
}

/** JSON in insertion order, with canonicalJson's value rules (undefined → dropped/null, non-finite and non-plain refused). */
function buildOrderJson(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) throw new TypeError(`build-order JSON: non-finite number ${value}`);
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "undefined":
      return "null";
    case "object": {
      if (Array.isArray(value)) return `[${value.map((v) => buildOrderJson(v)).join(",")}]`;
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) throw new TypeError("build-order JSON: non-plain objects are refused");
      const obj = value as Record<string, unknown>;
      // Engine key order: integer-like keys ascending first, then insertion order (deterministic for a given build).
      const keys = Object.keys(obj).filter((k) => obj[k] !== undefined);
      return `{${keys.map((k) => `${JSON.stringify(k)}:${buildOrderJson(obj[k])}`).join(",")}}`;
    }
    default:
      throw new TypeError(`build-order JSON: unsupported type ${typeof value}`);
  }
}

export interface JevCallProvenance {
  readonly endpoint: string;
  /** Absent on legacy Jev evidence. */
  readonly provider?: "openai";
  readonly answerSemantics?: "decision_indicator";
  readonly adapterRevision?: "openai-responses/v1" | "openai-responses/v2";
  readonly classifierConfigDigest?: Digest;
  readonly outputSchemaDigest?: Digest;
  readonly requestedModel: string;
  /** Versioned id the API reported (`model`); null when no valid response body. */
  readonly returnedModel: string | null;
  readonly questionSetDigest: Digest;
  readonly inputDigest: Digest;
  readonly source: JevSourceLabel;
  readonly itemId: string;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number; readonly cachedInputTokens?: number } | null;
  /** Wall time of the whole call including retries and backoff. */
  readonly latencyMs: number;
  /** Status of the last HTTP attempt; null when no response was received. */
  readonly httpStatus: number | null;
  readonly attempts: number;
  readonly outcome: "ok" | JevFailureKind;
  readonly startedAt: string;
  /** Serialization of the sent body; absent on records written before 2026-10-09 (those were "sorted-keys"). */
  readonly presentation?: JevRequestPresentation;
  /** sha256 (hex) of the exact body bytes sent; null when no body was built (missing key, circuit open). */
  readonly requestBodySha256?: string | null;
}

export type JevCallResult<Answer extends JevAnswer = JevAnswer> =
  | { readonly ok: true; readonly answers: Readonly<Record<string, Answer>>; readonly provenance: JevCallProvenance }
  | { readonly ok: false; readonly failure: JevFailureKind; readonly detail: string; readonly provenance: JevCallProvenance };

export type LegacyJevCallResult = JevCallResult<LegacyJevAnswer>;

export interface JevClientOptions {
  /** Defaults to `process.env.TYPESAFE_API_KEY`. `ask` fails `unauthorized` without network if absent. */
  readonly apiKey?: string;
  readonly endpoint?: string;
  readonly model?: string;
  /** Per-attempt timeout. Default 20 000 ms. */
  readonly timeoutMs?: number;
  /** Retries after the first attempt for 429/529 only. Default 3. */
  readonly maxRetries?: number;
  /** First backoff; doubles per retry, capped at `backoffMaxMs`; honors `retry-after` up to the cap. Defaults 500 / 5000. */
  readonly backoffInitialMs?: number;
  readonly backoffMaxMs?: number;
  /** Request body serialization; default JEV_DEFAULT_PRESENTATION. */
  readonly presentation?: JevRequestPresentation;
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

export interface JevClient {
  readonly model: string;
  readonly endpoint: string;
  /** Ask `questions` about a minted state; untagged input is minted (redacted, audited) first. */
  ask(state: PublicBenchmarkState | JevStateValue, questions: JevQuestionSet): Promise<JevCallResult>;
}

/** Hosted Jev cannot produce categorical indicators; live routing accepts both variants. */
export interface LegacyJevClient extends JevClient {
  ask(state: PublicBenchmarkState | JevStateValue, questions: JevQuestionSet): Promise<LegacyJevCallResult>;
}

// ---------- validation ----------

const PROB_SUM_TOL = 0.02;

function isUnit(x: unknown): x is number {
  return typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 1;
}

function validateProbabilities(p: unknown, expectedKeys: readonly string[], where: string): Record<string, number> {
  if (typeof p !== "object" || p === null || Array.isArray(p)) throw new TypeError(`${where}: probabilities not an object`);
  const rec = p as Record<string, unknown>;
  const got = Object.keys(rec).sort();
  const want = [...expectedKeys].sort();
  if (got.length !== want.length || got.some((k, i) => k !== want[i])) throw new TypeError(`${where}: probability keys do not match options`);
  let sum = 0;
  for (const k of want) {
    const v = rec[k];
    if (!isUnit(v)) throw new TypeError(`${where}: probability ${k} out of [0,1]`);
    sum += v;
  }
  if (Math.abs(sum - 1) > PROB_SUM_TOL) throw new TypeError(`${where}: probabilities sum to ${sum.toFixed(4)}`);
  return rec as Record<string, number>;
}

/** Parse an API response body against the question set; throws TypeError on anything malformed. */
export function parseJevResponse(
  body: unknown,
  questions: JevQuestionSet,
): { model: string; answers: Record<string, LegacyJevAnswer>; usage: { inputTokens: number; outputTokens: number } } {
  if (typeof body !== "object" || body === null) throw new TypeError("response is not an object");
  const root = body as Record<string, unknown>;
  if (typeof root.model !== "string" || root.model === "") throw new TypeError("response.model missing");
  const usage = root.usage as Record<string, unknown> | undefined;
  const it = usage?.input_tokens;
  const ot = usage?.output_tokens;
  if (!Number.isInteger(it) || (it as number) < 0 || !Number.isInteger(ot) || (ot as number) < 0) throw new TypeError("response.usage malformed");
  const raw = root.answers;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new TypeError("response.answers missing");
  const rawAnswers = raw as Record<string, unknown>;
  const extra = Object.keys(rawAnswers).filter((k) => !Object.hasOwn(questions, k));
  if (extra.length > 0) throw new TypeError(`unexpected answer keys: ${extra.join(",")}`);
  const answers: Record<string, LegacyJevAnswer> = {};
  for (const [key, q] of Object.entries(questions)) {
    const a = rawAnswers[key] as Record<string, unknown> | undefined;
    if (typeof a !== "object" || a === null) throw new TypeError(`${key}: answer missing`);
    if (a.type !== q.type) throw new TypeError(`${key}: answer type ${String(a.type)} != ${q.type}`);
    if (q.type === "choice") {
      const options = Object.keys(q.criteria);
      if (typeof a.choice !== "string" || !options.includes(a.choice)) throw new TypeError(`${key}: choice not an option`);
      if (!isUnit(a.confidence)) throw new TypeError(`${key}: confidence out of [0,1]`);
      const probabilities = validateProbabilities(a.probabilities, options, key);
      answers[key] = { type: "choice", choice: a.choice, probabilities, confidence: a.confidence };
    } else if (q.type === "score") {
      const levels = q.criteria.map((_, i) => String(i));
      const max = q.criteria.length - 1;
      if (typeof a.score !== "number" || !Number.isFinite(a.score) || a.score < -1e-9 || a.score > max + 1e-9) {
        throw new TypeError(`${key}: score out of [0,${max}]`);
      }
      if (!isUnit(a.confidence)) throw new TypeError(`${key}: confidence out of [0,1]`);
      const probabilities = validateProbabilities(a.probabilities, levels, key);
      answers[key] = { type: "score", score: a.score, probabilities, confidence: a.confidence };
    } else {
      if (!isUnit(a.noul)) throw new TypeError(`${key}: noul out of [0,1]`);
      answers[key] = { type: "noul", noul: a.noul };
    }
  }
  return { model: root.model, answers, usage: { inputTokens: it as number, outputTokens: ot as number } };
}

// ---------- client ----------

function failureForStatus(status: number): JevFailureKind {
  if (status === 401) return "unauthorized";
  if (status === 429) return "rate_limited";
  if (status === 529) return "overloaded";
  if (status >= 400 && status < 500) return "invalid_request";
  return "http_error";
}

function scrub(text: string, secret: string): string {
  return secret ? text.split(secret).join("[redacted]") : text;
}

export function createJevClient(options: JevClientOptions = {}): LegacyJevClient {
  const endpoint = options.endpoint ?? JEV_ENDPOINT;
  const model = options.model ?? JEV_DEFAULT_MODEL;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const maxRetries = Math.max(0, Math.min(options.maxRetries ?? 3, 8));
  const backoffInitialMs = options.backoffInitialMs ?? 500;
  const backoffMaxMs = options.backoffMaxMs ?? 5_000;
  const doFetch = options.fetchImpl ?? globalThis.fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = options.now ?? Date.now;
  const presentation = options.presentation ?? JEV_DEFAULT_PRESENTATION;
  if (!JEV_REQUEST_PRESENTATIONS.includes(presentation)) throw new TypeError(`unknown Jev request presentation ${String(presentation)}`);

  async function ask(input: PublicBenchmarkState | JevStateValue, questions: JevQuestionSet): Promise<LegacyJevCallResult> {
    // Hygiene first: untagged input is redacted and audited (throws → nothing below runs).
    const state = asJevState(input);
    const qsDigest = questionSetDigest(questions);
    const apiKey = options.apiKey ?? resolveJevApiKey();
    const startedMs = now();
    let attempts = 0;
    let lastStatus: number | null = null;
    let bodySha: string | null = null;
    const prov = (extra: Partial<JevCallProvenance> & Pick<JevCallProvenance, "outcome">): JevCallProvenance => ({
      endpoint,
      requestedModel: model,
      returnedModel: null,
      questionSetDigest: qsDigest,
      inputDigest: state.inputDigest,
      source: state.source,
      itemId: state.itemId,
      usage: null,
      latencyMs: now() - startedMs,
      httpStatus: lastStatus,
      attempts,
      startedAt: new Date(startedMs).toISOString(),
      presentation,
      requestBodySha256: bodySha,
      ...extra,
    });
    const fail = (failure: JevFailureKind, detail: string): LegacyJevCallResult => ({ ok: false, failure, detail: scrub(detail, apiKey), provenance: prov({ outcome: failure }) });
    if (!apiKey) return fail("unauthorized", `${JEV_API_KEY_ENV} not set; no request sent`);

    const body = jevRequestBody(presentation, model, questions, state.state);
    bodySha = sha256Hex(body);
    for (;;) {
      attempts += 1;
      let res: Response;
      try {
        res = await doFetch(endpoint, {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        const name = (error as { name?: string })?.name;
        if (name === "TimeoutError" || name === "AbortError") return fail("timeout", `attempt ${attempts} exceeded ${timeoutMs} ms`);
        return fail("network", String((error as Error)?.message ?? error));
      }
      lastStatus = res.status;
      if ((res.status === 429 || res.status === 529) && attempts <= maxRetries) {
        await res.body?.cancel().catch(() => undefined);
        const retryAfterS = Number(res.headers.get("retry-after"));
        const backoff = Math.min(backoffInitialMs * 2 ** (attempts - 1), backoffMaxMs);
        const wait = Number.isFinite(retryAfterS) && retryAfterS > 0 ? Math.min(retryAfterS * 1000, backoffMaxMs) : backoff;
        await sleep(wait);
        continue;
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        return fail(failureForStatus(res.status), `HTTP ${res.status}: ${text.slice(0, 300)}`);
      }
      let json: unknown;
      try {
        json = await res.json();
      } catch {
        return fail("malformed_response", "response body is not JSON");
      }
      try {
        const parsed = parseJevResponse(json, questions);
        return { ok: true, answers: parsed.answers, provenance: prov({ outcome: "ok", returnedModel: parsed.model, usage: parsed.usage }) };
      } catch (error) {
        const returned = typeof (json as { model?: unknown })?.model === "string" ? ((json as { model: string }).model) : null;
        return { ok: false, failure: "malformed_response", detail: scrub((error as Error).message, apiKey), provenance: prov({ outcome: "malformed_response", returnedModel: returned }) };
      }
    }
  }

  return { model, endpoint, ask };
}
