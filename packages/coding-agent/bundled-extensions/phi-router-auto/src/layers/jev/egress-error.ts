/** Jev egress refusal (leaf module: shared by public-state.ts and real-session-egress.ts without an import cycle). */

/** Closed refusal reason codes (no content): the decision log records one per egress_refused call. */
export type JevEgressRefusalCode =
  | "off_switch" | "audit_secret_literal" | "redaction_failed" | `unredactable:${string}` | "state_invalid" | "state_unscannable" | "other";

/** Classify a refusal reason into a code; detected kinds (e.g. EMAIL,SK_KEY) are kept, any text is dropped. */
export function egressRefusalCode(reason: string): JevEgressRefusalCode {
  if (/switched off/.test(reason)) return "off_switch";
  if (/audit row would contain a secret/.test(reason)) return "audit_secret_literal";
  const left = /unredactable content after redaction \(([A-Z0-9_,]{1,100})\)/.exec(reason);
  if (left !== null) return `unredactable:${left[1]}`;
  if (/redaction failed/.test(reason)) return "redaction_failed";
  if (/missing source label|missing benchmark item id|empty state/.test(reason)) return "state_invalid";
  if (/nesting too deep|non-finite|non-plain|unscannable/.test(reason)) return "state_unscannable";
  return "other";
}

let last: { readonly code: JevEgressRefusalCode; readonly atMs: number } | null = null;

export class JevEgressRefused extends Error {
  readonly code: JevEgressRefusalCode;
  constructor(reason: string) {
    super(`Jev egress refused: ${reason}`);
    this.name = "JevEgressRefused";
    this.code = egressRefusalCode(reason);
    last = { code: this.code, atMs: Date.now() };
  }
}

/**
 * The code of the most recent refusal in this process (within `maxAgeMs`), cleared on read: the decision-log writer of an
 * egress_refused call takes it (refusals and their logging are synchronous neighbours in every builder). null = none.
 */
export function takeEgressRefusalCode(maxAgeMs = 10_000): JevEgressRefusalCode | null {
  const l = last;
  last = null;
  return l !== null && Date.now() - l.atMs <= maxAgeMs ? l.code : null;
}
