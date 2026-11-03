/**
 * The ledger token estimator, a leaf so the decision-log parser (src/router-v41/parse.ts) can bound a handoff note
 * without loading the LEDGER-STEER renderer; src/continuity/ledger-steer.ts re-exports both names.
 */

/** Conservative token estimate (ids and digits tokenize densely): ceil(chars / 3). */
export const LEDGER_TOKEN_ESTIMATOR = "ceil(chars/3)" as const;

export function estimateLedgerTokens(text: string): number {
  return Math.ceil(text.length / 3);
}
