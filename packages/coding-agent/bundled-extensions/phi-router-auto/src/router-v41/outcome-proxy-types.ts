/**
 * OWNER: outcome proxies — leaf contract module (no imports) for the `outcome_proxy` decision-log row, so parse.ts and
 * types.ts (packaged with the native τ² cell) do not pull in the proxy computation. Semantics: outcome-proxy.ts.
 */

export const OUTCOME_PROXY_VERSION = "outcome-proxy-v1" as const;
export const PROXY_SIGNAL_KINDS = ["check", "reaction_meta", "revert", "reaction_text", "abandonment", "repeated_corrections"] as const;
export type ProxySignalKind = (typeof PROXY_SIGNAL_KINDS)[number];
export const PROXY_LABELS = ["success", "failure", "uncertain", "unknown"] as const;
export type ProxyLabel = (typeof PROXY_LABELS)[number];

export type SignalDetail = Readonly<Record<string, string | number | boolean | null>>;

export interface ProxySignal {
  readonly kind: ProxySignalKind;
  /** −1 failure evidence, +1 success evidence, 0 uninformative (logged for coverage). */
  readonly polarity: -1 | 0 | 1;
  readonly weight: number;
  readonly confidence: number;
  readonly textDerived: boolean;
  readonly detail: SignalDetail;
}

export interface OutcomeProxyBody {
  readonly kind: "outcome_proxy";
  readonly version: typeof OUTCOME_PROXY_VERSION;
  readonly scope: "request" | "task";
  readonly taskKey: string;
  /** For scope "task": the task's requests in order. */
  readonly requestKeys: readonly string[];
  readonly label: ProxyLabel;
  readonly score: number | null;
  readonly confidence: number;
  readonly signals: readonly ProxySignal[];
  readonly textDerived: boolean;
  readonly cueVersion: string | null;
}
