/**
 * Leaf constants shared by the router (default-table.ts) and the native τ² cell (eval/tau2/native/native-cell.mjs,
 * packaged and pinned in SOURCE-PACKAGE.json): no imports, so the package closure stays one file.
 */

export const TAU2_TOOL_SEMANTICS_PIN_ID = "tau2-adapter-projection-v1" as const;
/** v2 pin: v1's domains plus τ³ banking_knowledge (T16). New arms only; v1 arms keep their digests. */
export const TAU2_TOOL_SEMANTICS_PIN_V2_ID = "tau2-adapter-projection-v2" as const;
/** Coding arms: no commit gate (no τ² adapter); the pin is the error-signal semantics the trigger scores with. */
export const CODING_TOOL_SEMANTICS_PIN_ID = "coding-error-signals-v1" as const;

/** Receipt-binding domains each tool-semantics pin covers (the coding pin covers none: no τ² binding). */
export const PIN_DOMAINS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  [TAU2_TOOL_SEMANTICS_PIN_ID]: Object.freeze(["retail", "airline", "telecom"]),
  [TAU2_TOOL_SEMANTICS_PIN_V2_ID]: Object.freeze(["retail", "airline", "telecom", "banking_knowledge"]),
  [CODING_TOOL_SEMANTICS_PIN_ID]: Object.freeze([]),
});

/** τ² type label for a receipt-binding domain; lc30 needs an explicit label (it is an airline task subset). */
export function tau2TypeLabel(domain: string): string | null {
  if (domain === "banking_knowledge") return "tau3-banking_knowledge";
  return domain === "retail" || domain === "airline" || domain === "telecom" ? `tau2-${domain}` : null;
}
