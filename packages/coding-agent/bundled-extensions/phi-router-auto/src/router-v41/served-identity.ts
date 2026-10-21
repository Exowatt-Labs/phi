/**
 * Served identity from the gateway's response headers (Phi `after_provider_response`: status + normalized headers, emitted
 * before the stream body for the openai-completions transport the exowatt provider uses — installed phi 0.83.0-exo.65,
 * docs/extensions.md "after_provider_response"; binary: onResponse → emitOwn("after_provider_response", headers)).
 * LiteLLM reports the model group it routed to (`x-litellm-model-group`), the upstream model string
 * (`x-litellm-model-name`) and its own fallbacks (`x-litellm-fallback`, `x-litellm-attempted-fallbacks`,
 * `x-litellm-fallback-from` / `-to`): CONFIG-UPDATE-CACHE-V1 saw a 200 response served by `sol-openrouter-fallback`
 * (openrouter/openai/gpt-6.1-sol) for a request to `sol`. Nothing here is inferred: absent header → null / "unknown".
 * Pure.
 */

export interface ServedObservation {
  readonly status: number | null;
  /** x-litellm-model-group (the gateway route that served the call). */
  readonly modelGroup: string | null;
  /** x-litellm-model-name (gateway-reported upstream model string, e.g. openrouter/openai/gpt-6.1-sol). */
  readonly upstreamModel: string | null;
  /** true: the gateway fell back to another route; false: it reported 0 attempted fallbacks; "unknown": no fallback header. */
  readonly gatewayFallback: boolean | "unknown";
  readonly fallbackFrom: string | null;
  readonly fallbackTo: string | null;
  readonly fallbackReason: string | null;
}

const header = (h: Readonly<Record<string, unknown>>, name: string): string | null => {
  for (const [k, v] of Object.entries(h)) {
    if (k.toLowerCase() !== name) continue;
    const s = Array.isArray(v) ? v.join(",") : typeof v === "string" ? v : typeof v === "number" ? String(v) : null;
    const t = s?.trim() ?? "";
    return t === "" ? null : t.slice(0, 200);
  }
  return null;
};

/** null when the response carries no LiteLLM routing header at all (served identity stays unknown). */
export function servedFromHeaders(status: unknown, headers: unknown): ServedObservation | null {
  if (typeof headers !== "object" || headers === null || Array.isArray(headers)) return null;
  const h = headers as Readonly<Record<string, unknown>>;
  const modelGroup = header(h, "x-litellm-model-group"), upstreamModel = header(h, "x-litellm-model-name");
  const fb = header(h, "x-litellm-fallback"), attempted = header(h, "x-litellm-attempted-fallbacks");
  const fallbackFrom = header(h, "x-litellm-fallback-from"), fallbackTo = header(h, "x-litellm-fallback-to"), fallbackReason = header(h, "x-litellm-fallback-reason");
  if (modelGroup === null && upstreamModel === null && fb === null && attempted === null && fallbackFrom === null) return null;
  const n = attempted === null ? null : Number(attempted);
  const gatewayFallback: ServedObservation["gatewayFallback"] = fb?.toLowerCase() === "true" || (n !== null && Number.isFinite(n) && n > 0) || fallbackTo !== null ? true
    : fb?.toLowerCase() === "false" || n === 0 ? false : "unknown";
  return Object.freeze({ status: typeof status === "number" && Number.isFinite(status) ? status : null, modelGroup, upstreamModel, gatewayFallback, fallbackFrom, fallbackTo, fallbackReason });
}
