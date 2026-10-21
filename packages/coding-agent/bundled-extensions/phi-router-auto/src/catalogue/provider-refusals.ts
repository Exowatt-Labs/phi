/**
 * Observed provider refusals layered over the installed catalogue (SPEC §10 legal action table).
 * Refused actions are never deleted from the table (digest stability); they become ineligible.
 */
import { readFileSync } from "node:fs";
import type { ActionTable, ActionTableEntry } from "../contracts/catalogue.ts";
import type { ExactAction } from "../contracts/core.ts";

export const UNSUPPORTED_BY_PROVIDER = "unsupported_by_provider" as const;

export interface ProviderRefusalEvidence { readonly path: string; readonly sha256: string }
export interface ProviderRefusal {
  readonly action: ExactAction;
  readonly status: typeof UNSUPPORTED_BY_PROVIDER;
  readonly errorText: string;
  readonly observedAt: string;
  readonly evidence: readonly ProviderRefusalEvidence[];
}
export interface ProviderRefusals {
  readonly schemaVersion: 1;
  readonly kind: "provider-refusals/v1";
  readonly evidenceRoot: string;
  readonly refusals: readonly ProviderRefusal[];
}
export interface ActionEligibility {
  readonly eligible: boolean;
  readonly reason?: typeof UNSUPPORTED_BY_PROVIDER;
  readonly errorText?: string;
  readonly evidence?: readonly ProviderRefusalEvidence[];
}
export type EligibleActionTableEntry = ActionTableEntry & { readonly eligibility: ActionEligibility };
export type EligibleActionTable = Omit<ActionTable, "entries"> & { readonly entries: readonly EligibleActionTableEntry[] };

export const DEFAULT_REFUSALS_PATH = "eval/tau2/catalogue-overrides.json";

const sameAction = (a: ExactAction, b: ExactAction): boolean =>
  a.providerId === b.providerId && a.modelId === b.modelId && a.effort === b.effort;

export function parseProviderRefusals(value: unknown): ProviderRefusals {
  const v = value as Partial<ProviderRefusals> | null;
  if (!v || v.schemaVersion !== 1 || v.kind !== "provider-refusals/v1" || typeof v.evidenceRoot !== "string" || !Array.isArray(v.refusals)) {
    throw new Error("provider refusals must be {schemaVersion: 1, kind: provider-refusals/v1, evidenceRoot, refusals[]}");
  }
  for (const r of v.refusals as ProviderRefusal[]) {
    if (r?.status !== UNSUPPORTED_BY_PROVIDER || typeof r.errorText !== "string" || typeof r.observedAt !== "string"
      || !r.action || typeof r.action.providerId !== "string" || typeof r.action.modelId !== "string" || typeof r.action.effort !== "string"
      || !Array.isArray(r.evidence) || r.evidence.length === 0
      || r.evidence.some((e) => typeof e?.path !== "string" || !/^[0-9a-f]{64}$/.test(e.sha256))) {
      throw new Error("invalid provider refusal entry (needs action, status unsupported_by_provider, errorText, observedAt, evidence[{path, sha256}])");
    }
  }
  return v as ProviderRefusals;
}

export function loadProviderRefusals(path: string = DEFAULT_REFUSALS_PATH): ProviderRefusals {
  return parseProviderRefusals(JSON.parse(readFileSync(path, "utf8")));
}

export function findProviderRefusal(action: ExactAction, overrides: ProviderRefusals): ProviderRefusal | null {
  return overrides.refusals.find((r) => sameAction(r.action, action)) ?? null;
}

/** Mark refused actions ineligible; all rows (and the table digest) are preserved. */
export function applyProviderRefusals(table: ActionTable, overrides: ProviderRefusals): EligibleActionTable {
  return {
    ...table,
    entries: table.entries.map((entry): EligibleActionTableEntry => {
      const refusal = findProviderRefusal(entry.action, overrides);
      return {
        ...entry,
        eligibility: refusal === null
          ? { eligible: true }
          : { eligible: false, reason: UNSUPPORTED_BY_PROVIDER, errorText: refusal.errorText, evidence: refusal.evidence },
      };
    }),
  };
}

/** Message for a refused action, or null. */
export function providerRefusalMessage(action: ExactAction, overrides: ProviderRefusals): string | null {
  const r = findProviderRefusal(action, overrides);
  if (r === null) return null;
  return `${action.providerId}/${action.modelId}@${action.effort} is ${UNSUPPORTED_BY_PROVIDER}: ${r.errorText} `
    + `(observed ${r.observedAt}; evidence under ${overrides.evidenceRoot}: ${r.evidence.map((e) => `${e.path}#${e.sha256.slice(0, 12)}`).join(", ")})`;
}
