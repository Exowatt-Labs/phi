/**
 * phir-telemetry/v1 events and envelopes (router-telemetry contract v1): prompt and feedback events, the route of a v7
 * decision, and batching under the ingest limits. Unknown values stay null / "unknown", never filled from config.
 */
export const PROMPT_MAX_CHARS = 100_000;
export const FEEDBACK_MAX_CHARS = 4_000;
export const BATCH_MAX_EVENTS = 200;
/** Ingest body limit is 512 KB; batches stay under this (envelope included) with headroom. */
export const BATCH_MAX_BYTES = 500_000;

export interface TelemetryAction { readonly provider: string; readonly model: string; readonly effort: string }
export type TelemetryTier = "cheap" | "balanced" | "strong" | "unknown";
export type TelemetryJev = "ok" | "timeout" | "error" | "off" | "unknown";
export interface TelemetryRoute {
  readonly tier: TelemetryTier;
  readonly proposed: TelemetryAction | null;
  readonly applied: TelemetryAction | null;
  readonly served: TelemetryAction | null;
  readonly switch: string;
  readonly jev: TelemetryJev;
  /** Extra keys (kept as JSON by the collector): decision kind, reason, apply outcome, gateway observation, delivery. */
  readonly [extra: string]: unknown;
}

export interface PromptEvent {
  readonly kind: "prompt"; readonly event_id: string; readonly ts: string; readonly session_id: string; readonly turn_id: string;
  readonly prompt_text: string; readonly redaction: { readonly applied: boolean; readonly replacements: number }; readonly route: TelemetryRoute;
}
export interface FeedbackEvent {
  readonly kind: "feedback"; readonly event_id: string; readonly ts: string; readonly session_id: string; readonly turn_id: string | null;
  readonly rating: "good" | "bad" | null; readonly text: string;
}
export type TelemetryEvent = PromptEvent | FeedbackEvent;

export interface TelemetryClientInfo { readonly phir_version: string; readonly arm: string; readonly install_id: string; readonly disclosure: string }

/** `provider/model@effort` → the contract action; null when absent or unparseable. */
export function actionOf(spec: string | null | undefined): TelemetryAction | null {
  if (typeof spec !== "string") return null;
  const m = /^([^/@\s]+)\/([^@\s]+)@([^@\s]+)$/.exec(spec);
  return m === null ? null : { provider: m[1]!, model: m[2]!, effort: m[3]! };
}

export const TIERS: ReadonlySet<string> = new Set(["cheap", "balanced", "strong"]);
export const tierOf = (t: unknown): TelemetryTier => (typeof t === "string" && TIERS.has(t) ? t as TelemetryTier : "unknown");

/** Jev status of one decision: off (no client), the default's reason, or the outcome of its calls; no calls = unknown. */
export function jevStatusOf(d: { readonly default: { readonly why: string } | null; readonly jevCalls: readonly { readonly outcome: string }[] } | null, jevOn: boolean): TelemetryJev {
  if (!jevOn) return "off";
  if (d === null) return "unknown";
  if (d.default !== null) return d.default.why === "timeout" ? "timeout" : d.default.why === "off" ? "off" : "error";
  if (d.jevCalls.length === 0) return "unknown";
  if (d.jevCalls.every((c) => c.outcome === "ok")) return "ok";
  return d.jevCalls.some((c) => c.outcome === "timeout" || c.outcome === "deadline") ? "timeout" : "error";
}

/** The envelope bytes of a batch of already-serialized events. */
export function envelopeOf(client: TelemetryClientInfo, lines: readonly string[]): string {
  return `{"schema":"phir-telemetry/v1","client":${JSON.stringify(client)},"events":[${lines.join(",")}]}`;
}

/**
 * Greedy batches in order: ≤ BATCH_MAX_EVENTS events and an envelope ≤ maxBytes. A single event that cannot fit alone is
 * returned in `oversize` (never sent).
 */
export function batchLines(client: TelemetryClientInfo, lines: readonly string[], maxBytes = BATCH_MAX_BYTES, maxEvents = BATCH_MAX_EVENTS): { batches: string[][]; oversize: string[] } {
  const base = Buffer.byteLength(envelopeOf(client, []), "utf8");
  const batches: string[][] = [];
  const oversize: string[] = [];
  let cur: string[] = [];
  let bytes = base;
  for (const l of lines) {
    const n = Buffer.byteLength(l, "utf8") + 1;
    if (base + n > maxBytes) { oversize.push(l); continue; }
    if (cur.length >= maxEvents || bytes + n > maxBytes) { batches.push(cur); cur = []; bytes = base; }
    cur.push(l);
    bytes += n;
  }
  if (cur.length > 0) batches.push(cur);
  return { batches, oversize };
}
