/**
 * OWNER: router-v5 `serving`. Provider-error classification shared by the live serving module (serving.ts) and the
 * SWE cell's infrastructure censoring (eval/swebench/swebench-cell.mjs re-exports `isTransportErrorMessage`).
 * Pure; no I/O. Text patterns only: Phi hands extensions the assistant message's `stopReason` / `errorMessage`
 * (no HTTP status), so the status code is read from the message text when the SDK wrote one.
 *
 * Scope (design: docs/spec/router-v5.md `serving`):
 *  - `gateway`: the client could not reach the provider's base URL at all (connection refused, DNS, reset, socket
 *    hang up, generic "Connection error."). Every model behind that provider shares the failure.
 *  - `model`: the provider answered but this model could not serve (5xx/502/503/504, overloaded, 429, timeouts,
 *    unknown/invalid model id, access denied for the model, empty or unexplained error).
 * Not serving failures (never counted toward health): context overflow, safety refusal, invalid request bodies.
 */

/** Provider-unreachable / transport failures: infrastructure, never a task outcome (moved from swebench-cell.mjs). */
export const TRANSPORT_ERROR = /connection error|fetch failed|ECONN\w*|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|socket hang up|network (error|is unreachable)|timed? ?out|terminated|unreachable|bad gateway|service unavailable|gateway time-?out|\b50[234]\b|other side closed|premature close/i;

export function isTransportErrorMessage(message: unknown): boolean {
  return typeof message === "string" && message.length > 0 && TRANSPORT_ERROR.test(message);
}

/** The base URL itself is unreachable (subset of TRANSPORT_ERROR without HTTP statuses or timeouts). */
const GATEWAY_UNREACHABLE = /connection error|APIConnectionError|fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|getaddrinfo|socket hang up|other side closed|connection refused|network is unreachable|premature close|EPIPE|certificate|self[- ]signed/i;
const TIMEOUT = /timed? ?out|timeout|ETIMEDOUT|deadline/i;
const CAPACITY = /overloaded|rate.?limit|too many requests|\b429\b|\b529\b|ResourceExhausted|throttl/i;
/** The provider does not serve this model id (deterministic: retrying the same id cannot succeed). */
const MODEL_NOT_SERVED = /model[_ ]not[_ ]found|not_found_error|invalid model|unknown model|no such model|model .{0,80}(does not exist|not (found|available|supported))|no (healthy )?deployments?|\b404\b|not allowed to access model|access to model .{0,40}denied|model is not available/i;
const SERVER = /\b50[0-4]\b|\b52[0-4]\b|bad gateway|service.?(temporarily.?)?unavailable|server.?error|internal.?error|gateway time-?out|provider.?returned.?error|upstream|stream ended|ended without|terminated|TransferEncodingError|response payload is not completed/i;
const CONTEXT_OVERFLOW = /context.?(length|window)|prompt is too long|too many tokens|token limit exceeded|maximum context|input length/i;
const REFUSAL = /safety classifier declined|refusal|usage policy|content.?filter|guardrail/i;
const INVALID_REQUEST = /\b400\b|invalid.?request|bad request|validation error|\b422\b/i;
const AUTH = /\b401\b|\b403\b|unauthori[sz]ed|forbidden|invalid api key|authentication|permission denied|insufficient_quota|quota exceeded|out of budget|billing/i;
/** Gateway deployments cooling down ("No deployments available for selected model, Try again in 5 seconds"). */
const NO_DEPLOYMENTS = /no (healthy )?deployments?/i;
const TRY_AGAIN = /try again/i;
/** Provider wait hint on a capacity error ("Try again in 5 seconds"). */
const TRY_AGAIN_IN = /try again in (\d+(?:\.\d+)?) ?(ms|milliseconds?|s|secs?|seconds?)\b/i;

/** A capacity failure, with the provider's wait hint when the text carries one. */
function capacity(text: string, detail: string): ServingOutcome {
  const m = TRY_AGAIN_IN.exec(text);
  const ms = m === null ? null : Number(m[1]) * (/^m/i.test(m[2]!) ? 1 : 1000);
  return { kind: "failure", failure: "capacity", scope: "model", detail, ...(ms !== null && Number.isFinite(ms) && ms >= 0 ? { retryAfterMs: Math.round(ms) } : {}) };
}

export const SERVING_FAILURE_KINDS = [
  /** Base URL unreachable (gateway scope). */
  "gateway_unreachable",
  /** Model id not served / not allowed (deterministic: opens the model breaker at once). */
  "model_not_served",
  /** 5xx / bad gateway / unavailable / stream cut (transient). */
  "server_error",
  /** 429 / overloaded / throttled (transient). */
  "capacity",
  /** Provider-side or SDK timeout (transient). */
  "timeout",
  /** No stream progress within the router's per-call deadline (transient). */
  "deadline",
  /** Assistant message ended `stop` with no content and no output tokens. */
  "empty_response",
  /** stopReason `error` with no recognizable text (transient). */
  "unknown_error",
  /** Credentials / quota rejected for this model (deterministic). */
  "auth_or_quota",
] as const;
export type ServingFailureKind = (typeof SERVING_FAILURE_KINDS)[number];

export const SERVING_FAILURE_SCOPES = ["gateway", "model"] as const;
export type ServingFailureScope = (typeof SERVING_FAILURE_SCOPES)[number];

/** Kinds that cannot succeed on a same-model retry: the model breaker opens on the first one. */
export const DETERMINISTIC_FAILURE_KINDS: readonly ServingFailureKind[] = Object.freeze(["model_not_served", "auth_or_quota"]);

export const NOT_SERVING_REASONS = ["context_overflow", "refusal", "invalid_request", "aborted"] as const;
export type NotServingReason = (typeof NOT_SERVING_REASONS)[number];

export type ServingOutcome =
  | { readonly kind: "ok" }
  /** `retryAfterMs`: capacity only, the provider's "try again in N" hint (absent when the text has none). */
  | { readonly kind: "failure"; readonly failure: ServingFailureKind; readonly scope: ServingFailureScope; readonly detail: string; readonly retryAfterMs?: number }
  /** An error that is the request's fault (or the user's abort), not the provider's: never counted toward health. */
  | { readonly kind: "not_serving"; readonly reason: NotServingReason; readonly detail: string };

/** Minimal assistant-message shape (Phi `AssistantMessage`). */
export interface AssistantOutcomeLike {
  readonly stopReason?: unknown;
  readonly errorMessage?: unknown;
  readonly content?: unknown;
  readonly usage?: unknown;
}

/** First line of an error text, capped (decision rows never carry more). */
export function shortDetail(text: unknown, max = 200): string {
  const s = typeof text === "string" ? text.split("\n", 1)[0]!.trim() : "";
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** Classify one provider error text (stopReason `error`). Contract unchanged by the refusal switch (see classifyAssistantOutcomeRefusalAware). */
export function classifyProviderError(errorMessage: unknown): ServingOutcome {
  return classifyText(errorMessage, true);
}

function classifyText(errorMessage: unknown, looseRefusal: boolean): ServingOutcome {
  const text = typeof errorMessage === "string" ? errorMessage : "";
  const detail = shortDetail(text);
  if (text === "") return { kind: "failure", failure: "unknown_error", scope: "model", detail: "(no error text)" };
  if (looseRefusal && REFUSAL.test(text)) return { kind: "not_serving", reason: "refusal", detail };
  if (CONTEXT_OVERFLOW.test(text) && !CAPACITY.test(text)) return { kind: "not_serving", reason: "context_overflow", detail };
  if (GATEWAY_UNREACHABLE.test(text)) return { kind: "failure", failure: "gateway_unreachable", scope: "gateway", detail };
  // The gateway's "No deployments available … Try again in N seconds" (429, deployments cooling down) is capacity, not
  // model-not-served; every other model-not-served text stays deterministic. Auth / quota texts keep their class.
  if (NO_DEPLOYMENTS.test(text) && (TRY_AGAIN.test(text) || /\b429\b/.test(text)) && !AUTH.test(text)) return capacity(text, detail);
  if (MODEL_NOT_SERVED.test(text)) return { kind: "failure", failure: "model_not_served", scope: "model", detail };
  if (AUTH.test(text)) return { kind: "failure", failure: "auth_or_quota", scope: "model", detail };
  if (CAPACITY.test(text)) return capacity(text, detail);
  if (TIMEOUT.test(text)) return { kind: "failure", failure: "timeout", scope: "model", detail };
  if (SERVER.test(text)) return { kind: "failure", failure: "server_error", scope: "model", detail };
  if (INVALID_REQUEST.test(text)) return { kind: "not_serving", reason: "invalid_request", detail };
  return { kind: "failure", failure: "unknown_error", scope: "model", detail };
}

function hasContent(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some((b: { type?: unknown; text?: unknown; thinking?: unknown }) => {
    if (b?.type === "toolCall") return true;
    if (b?.type === "text") return typeof b.text === "string" && b.text.trim() !== "";
    if (b?.type === "thinking") return typeof b.thinking === "string" && b.thinking.trim() !== "";
    return false;
  });
}

function outputTokens(usage: unknown): number | null {
  const o = (usage as { output?: unknown } | undefined)?.output;
  return typeof o === "number" && Number.isFinite(o) ? o : null;
}

/** Classify a finalized assistant message: ok, a provider failure (with scope), or a not-serving error. */
export function classifyAssistantOutcome(message: AssistantOutcomeLike): ServingOutcome {
  if (message.stopReason === "error") return classifyProviderError(message.errorMessage);
  if (message.stopReason === "aborted") return { kind: "not_serving", reason: "aborted", detail: shortDetail(message.errorMessage) || "aborted" };
  if (message.stopReason === "stop" && !hasContent(message.content) && (outputTokens(message.usage) ?? 0) === 0) {
    return { kind: "failure", failure: "empty_response", scope: "model", detail: "empty assistant message (no content, 0 output tokens)" };
  }
  return { kind: "ok" };
}

// ---------------------------------------------------------------- refusal-aware classification (switch servingRefusalFallback)

/**
 * How far a refusal reaches: `model` — a per-model safety classifier declined (Phi exo.65: "Retrying the same request on a
 * different model … usually succeeds"), so only that (provider, model) is excluded; `family` — a provider- or gateway-side
 * content policy (e.g. the gateway's OpenAI usage-policy 400 on rapid-mlx-289, triggered by the request content), which
 * every model of that family behind the same provider is expected to repeat.
 */
export type RefusalScope = "model" | "family";
export const REFUSAL_FORMS = ["refusal_field", "safety_classifier", "stop_reason_refusal", "provider_policy", "guardrail_block"] as const;
export type RefusalForm = (typeof REFUSAL_FORMS)[number];
export interface ProviderRefusal {
  readonly form: RefusalForm;
  readonly scope: RefusalScope;
  /** First line of the provider error text, ≤ 200 chars. */
  readonly detail: string;
}

/** Anchored refusal forms only (no bare "refusal" / "guardrail" / "content filter" words). */
const STRICT_REFUSAL_FORMS: readonly (readonly [RefusalForm, RefusalScope, RegExp])[] = [
  ["safety_classifier", "model", /safety classifier declined/i],
  ["stop_reason_refusal", "model", /stop_reason.{0,3}: ?.?refusal/i],
  ["provider_policy", "family", /flagged as potentially violating|violat\w*.{0,40}usage polic|blocked under .{0,40}usage policy/i],
  ["guardrail_block", "family", /blocked by .{0,40}guardrail|guardrail intervened/i],
];

/** Assistant message fields the refusal-aware classifier reads (Phi exo.65 sets `refusal` on an Anthropic decline). */
export interface RefusalAwareMessageLike extends AssistantOutcomeLike {
  readonly providerErrorMessage?: unknown;
  readonly refusal?: unknown;
}

/**
 * Strict provider-refusal detection (switch servingRefusalFallback): stopReason `error` and either Phi's `refusal` field,
 * or an anchored refusal form in the error text that matches no transport / 5xx / timeout / capacity / auth-quota /
 * model-not-served / context-overflow pattern (so a guardrail service outage or timeout is a serving failure, and a 403
 * citing an access "usage policy" is an auth failure, not a refusal). Null = not a refusal.
 */
export function detectProviderRefusal(message: RefusalAwareMessageLike): ProviderRefusal | null {
  if (message.stopReason !== "error") return null;
  const texts = [message.errorMessage, message.providerErrorMessage].filter((t): t is string => typeof t === "string" && t !== "");
  const detail = shortDetail(texts[0] ?? "") || "(no error text)";
  if (message.refusal !== undefined && message.refusal !== null && message.refusal !== false) return { form: "refusal_field", scope: "model", detail };
  const text = texts.join("\n");
  if (text === "" || GATEWAY_UNREACHABLE.test(text) || TIMEOUT.test(text) || CAPACITY.test(text) || SERVER.test(text) || TRANSPORT_ERROR.test(text)) return null;
  if (AUTH.test(text) || MODEL_NOT_SERVED.test(text) || CONTEXT_OVERFLOW.test(text)) return null;
  for (const [form, scope, re] of STRICT_REFUSAL_FORMS) if (re.test(text)) return { form, scope, detail };
  return null;
}

/**
 * Refusal-aware classification (switch servingRefusalFallback only; classifyAssistantOutcome is unchanged for the off
 * path): a strict refusal is `not_serving` / `refusal`; any other error is classified without the loose refusal words,
 * so e.g. "503 … guardrail service unavailable" is a `server_error` (retry_same) and "Invalid value: 'refusal'" an
 * invalid request.
 */
export function classifyAssistantOutcomeRefusalAware(message: RefusalAwareMessageLike): { readonly outcome: ServingOutcome; readonly refusal: ProviderRefusal | null } {
  if (message.stopReason !== "error") return { outcome: classifyAssistantOutcome(message), refusal: null };
  const refusal = detectProviderRefusal(message);
  if (refusal !== null) return { outcome: { kind: "not_serving", reason: "refusal", detail: refusal.detail }, refusal };
  return { outcome: classifyText(message.errorMessage, false), refusal: null };
}
