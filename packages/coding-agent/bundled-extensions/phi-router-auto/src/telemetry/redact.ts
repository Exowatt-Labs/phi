/**
 * Telemetry text redaction: the Jev real-session redactor (src/layers/jev/egress-hygiene.ts redactState: redact, re-scan,
 * fail closed) plus the telemetry token as an extra literal. A refusal never drops the event: the text becomes
 * WITHHELD_TEXT. Bounded work (review S3):
 *  - raw input is cut to 1.1 × the output limit first;
 *  - private-key blocks (the only multi-line rule) are replaced on the whole text, and every run of more than LONG_RUN_CHARS (one linear scan)
 *    characters without whitespace is replaced by a marker (the word-class rules backtrack quadratically inside such runs:
 *    100,000 chars of `a-a-…` took ~23 s);
 *  - the remaining cost is estimated as Σ(run length)² over whitespace-delimited runs. Within CHUNK_COST the text is
 *    redacted whole; above it, it is cut into chunks at "safe" whitespace (no `:` `=` quote, backtick, `bearer` or
 *    `authorization` within SAFE_WINDOW characters on either side, so no rule's match can straddle a cut), each chunk
 *    redacted in its own event-loop turn. A stretch with no safe cut within the chunk budget is omitted (fail closed).
 *  - the cut to the output limit happens after redaction, and the cut tail is re-scanned.
 * NUL characters are replaced (the collector's store rejects them).
 */
import { redactState, scanState } from "../layers/jev/egress-hygiene.ts";
import type { RedactOptions } from "../layers/jev/redact.ts";

export const WITHHELD_TEXT = "[withheld: redaction refused]";
export const LONG_RUN_CHARS = 512;
/** Σ run² budget of one redaction call (measured ~5.5 ms per 1e6 on the worst input, re-scan included: ≈ 6 ms per call). */
export const CHUNK_COST = 1_000_000;
const SAFE_WINDOW = 128;
const RAW_FACTOR = 1.1;

export interface TelemetryText {
  readonly text: string;
  readonly redaction: { readonly applied: boolean; readonly replacements: number };
  /** Characters cut (raw beyond 1.1 × the limit, plus redacted text beyond the limit); 0 = none. */
  readonly truncated: number;
  readonly withheld: boolean;
}

const WITHHELD: TelemetryText = Object.freeze({ text: WITHHELD_TEXT, redaction: Object.freeze({ applied: false, replacements: 0 }), truncated: 0, withheld: true });
/** JS `\s` as a char-code test (one definition for the run scan, the cost estimate and the cut points). */
const isSpaceCode = (c: number): boolean => c === 32 || (c >= 9 && c <= 13) || c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a)
  || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;
/** Replace every run of more than LONG_RUN_CHARS non-space characters (one linear pass; a `\S{513,}` regex rescans each run). */
function replaceLongRuns(text: string): { text: string; replaced: number } {
  let out = "", from = 0, start = 0, replaced = 0;
  for (let i = 0; i <= text.length; i++) {
    if (i < text.length && !isSpaceCode(text.charCodeAt(i))) continue;
    if (i - start > LONG_RUN_CHARS) {
      out += `${text.slice(from, start)}[omitted: ${i - start}-character run without spaces]`;
      from = i;
      replaced += 1;
    }
    start = i + 1;
  }
  return { text: replaced === 0 ? text : out + text.slice(from), replaced };
}
// Same pattern as src/layers/jev/redact.ts PRIVATE_KEY (it is not exported); run here on the whole text before chunking.
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----|$)/g;
const TRIGGER_WORD = /bearer|authorization/gi;
const truncMark = (n: number): string => `\n[truncated: ${n} characters omitted]`;
const nextTurn = (): Promise<void> => new Promise((r) => setImmediate(r));

/** Pre-pass (linear): NUL, private-key blocks, long runs. */
function prepass(raw: string): { text: string; replacements: number } {
  let n = 0;
  const keys = raw.replace(/\u0000/g, "�").replace(PRIVATE_KEY, () => { n += 1; return "[REDACTED_PRIVATE_KEY]"; });
  const runs = replaceLongRuns(keys);
  return { text: runs.text, replacements: n + runs.replaced };
}

/** Σ(run length)² over whitespace-delimited runs (linear). */
export function redactionCost(text: string): number {
  let cost = 0, run = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (isSpaceCode(c)) { cost += run * run; run = 0; } else run += 1;
  }
  return cost + run * run;
}

/**
 * Cut points: pieces whose concatenation is the text, each with cost ≤ CHUNK_COST, cut only at safe whitespace; a stretch
 * without a safe cut inside the budget is marked omitted (up to the next safe cut).
 */
export function chunkForRedaction(text: string): { readonly text: string; readonly omitted: boolean }[] {
  const n = text.length;
  // Trigger prefix sums: a char is a trigger if it is : = " ' ` or starts a trigger word.
  const trig = new Uint8Array(n);
  for (let i = 0; i < n; i++) { const c = text[i]; if (c === ":" || c === "=" || c === "\"" || c === "'" || c === "`") trig[i] = 1; }
  for (const m of text.matchAll(TRIGGER_WORD)) for (let k = 0; k < m[0].length; k++) trig[m.index + k] = 1;
  const pre = new Uint32Array(n + 1);
  for (let i = 0; i < n; i++) pre[i + 1] = pre[i]! + trig[i]!;
  const isWs = (i: number): boolean => isSpaceCode(text.charCodeAt(i));
  const safe = (i: number): boolean => isWs(i) && pre[Math.min(n, i + SAFE_WINDOW + 1)]! - pre[Math.max(0, i - SAFE_WINDOW)]! === 0;
  const out: { text: string; omitted: boolean }[] = [];
  let start = 0;
  while (start < n) {
    // Walk forward accumulating run cost; remember the last safe cut within budget.
    let cost = 0, run = 0, lastSafe = -1, i = start;
    for (; i < n; i++) {
      if (isWs(i)) { cost += run * run; run = 0; if (cost > CHUNK_COST) break; if (safe(i)) lastSafe = i; }
      else { run += 1; if (cost + run * run > CHUNK_COST) break; }
    }
    if (i >= n) { out.push({ text: text.slice(start), omitted: false }); break; }
    if (lastSafe >= start) { out.push({ text: text.slice(start, lastSafe + 1), omitted: false }); start = lastSafe + 1; continue; }
    // No safe cut within budget: omit up to the next safe cut (or the end).
    let j = i;
    while (j < n && !safe(j)) j++;
    out.push({ text: text.slice(start, Math.min(n, j + 1)), omitted: true });
    start = Math.min(n, j + 1);
  }
  return out;
}

/** Redact for upload; at most one bounded redaction call per event-loop turn. Never throws. */
export async function redactTelemetryText(input: string, maxChars: number, options: RedactOptions, yieldTurn: () => Promise<void> = nextTurn): Promise<TelemetryText> {
  try {
    if (typeof input !== "string") return WITHHELD;
    const limit = Math.ceil(maxChars * RAW_FACTOR);
    const cut = input.length > limit ? input.length - limit : 0;
    const pre = prepass(cut > 0 ? input.slice(0, limit) : input);
    let replacements = pre.replacements;
    const pieces = redactionCost(pre.text) <= CHUNK_COST ? [{ text: pre.text, omitted: false }] : chunkForRedaction(pre.text);
    let text = "";
    let dropped = 0;
    for (let k = 0; k < pieces.length; k++) {
      const p = pieces[k]!;
      if (text.length > maxChars) { dropped += p.text.length; continue; }
      if (p.omitted) {
        replacements += 1;
        const ws = /\s$/.test(p.text) ? p.text.slice(-1) : "";
        text += `[omitted: ${p.text.length} characters that could not be scanned in bounded time]${ws}`;
        continue;
      }
      if (k > 0 || pieces.length > 1) await yieldTurn(); // chunked: planning and each chunk get their own turn
      const r = redactState({ text: p.text }, options);
      text += (r.state as { text: string }).text;
      replacements += Object.values(r.counts).reduce((a, x) => a + x, 0);
    }
    const truncated = Math.max(0, text.length - maxChars) + dropped + cut;
    if (truncated > 0) {
      const keep = Math.max(0, maxChars - truncMark(truncated + maxChars).length);
      const omittedHere = Math.max(0, text.length - keep) + dropped + cut;
      text = text.slice(0, keep);
      // The cut can only end a match early; re-scan the tail around it (bounded) and refuse on any finding.
      if (scanState({ text: text.slice(Math.max(0, keep - 4 * SAFE_WINDOW)) }, options).length > 0) return WITHHELD;
      text += truncMark(omittedHere);
      return { text, redaction: { applied: true, replacements }, truncated: omittedHere, withheld: false };
    }
    return { text, redaction: { applied: true, replacements }, truncated: 0, withheld: false };
  } catch {
    return WITHHELD; // any redactor refusal (JevEgressRefused) or error: fail closed
  }
}
