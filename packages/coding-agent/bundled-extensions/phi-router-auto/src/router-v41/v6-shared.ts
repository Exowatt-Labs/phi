/**
 * The router v6 names router v7 reuses: the v6 revision, the /router usage lines and the decision margins. A leaf (it
 * imports only live-ab.ts) so v7 code can use them without loading v6.ts; v6.ts re-exports every name.
 */

import { LIVEAB_COMMAND_USAGE } from "./live-ab.ts";

export const ROUTER_V6_REVISION = "router-v6/v1" as const;

// ---------------------------------------------------------------- decision margin (runner-up)

export interface DecisionMargin {
  readonly question: string;
  readonly choice: string;
  readonly probability: number;
  readonly runnerUp: string | null;
  readonly runnerUpProbability: number | null;
  readonly margin: number | null;
}

export function decisionMargin(question: string, probabilities: Readonly<Record<string, number>>): DecisionMargin | null {
  const r = Object.entries(probabilities).filter(([, p]) => Number.isFinite(p)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (r.length === 0) return null;
  const second = r[1];
  return Object.freeze({ question, choice: r[0]![0], probability: r[0]![1], runnerUp: second?.[0] ?? null, runnerUpProbability: second?.[1] ?? null,
    margin: second === undefined ? null : r[0]![1] - second[1] });
}

/** Margin of a noul answer against its threshold (choice = fires|holds). */
export function thresholdMargin(question: string, value: number, threshold: number): DecisionMargin {
  const fires = value > threshold;
  return Object.freeze({ question, choice: fires ? "fires" : "holds", probability: value, runnerUp: fires ? "holds" : "fires", runnerUpProbability: threshold, margin: Math.abs(value - threshold) });
}

// ---------------------------------------------------------------- user controls (/router)

export const ROUTER_COMMAND_USAGE = "/router [status] | pin <provider>/<model>@<effort> | unpin | off | on | cap <usd>|off | value <usd>|default";
/** Live A/B arms only (params.v6.liveAB). */
export const ROUTER_LIVEAB_USAGE = `/router ${LIVEAB_COMMAND_USAGE}`;
