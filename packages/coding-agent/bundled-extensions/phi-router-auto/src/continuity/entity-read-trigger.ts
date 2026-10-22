/**
 * Domain-neutral switch-down trigger `adapter-entity-read-v1`
 * (docs/research/2026-10-06-neutral-switch-trigger.md).
 *
 * Replaces a hand-made `switchDown.requireObservedTools` list with a rule
 * derived from each domain adapter's tool classification: switch-down becomes
 * eligible once, in the identified domain, an identity-resolution read and a
 * read of a stateful entity record (order, reservation, account, line, ...)
 * have both settled cleanly. A domain that declares no identity tools (BFCL)
 * needs only the entity read.
 *
 * The domain is identified from the observed tool universe, never from a
 * caller label: a domain stays a candidate only while every tool name seen in
 * the cell (error or not) belongs to its declared universe. The trigger fires
 * only when the candidate set is non-empty and every candidate is satisfied;
 * an unknown tool empties the set and the trigger never fires (fail closed:
 * the frontier stays).
 *
 * Pure and sticky. Tool results arrive through `SignalRow.recentToolResults`
 * (a trace-wide sliding window), so the flags are order-free per domain: a
 * re-scanned result never changes an already-set flag.
 */

import type { RecentToolResult } from "./execution-signals.ts";
import { AIRLINE_ENTITY_READ } from "./domain-adapters/airline.ts";
import { BFCL_ENTITY_READ } from "./domain-adapters/bfcl.ts";
import { RETAIL_ENTITY_READ } from "./domain-adapters/retail.ts";
import { TELECOM_ENTITY_READ } from "./domain-adapters/telecom.ts";

export const ENTITY_READ_TRIGGER_V1 = "adapter-entity-read-v1" as const;
export type SwitchDownTrigger = typeof ENTITY_READ_TRIGGER_V1;
export const SWITCH_DOWN_TRIGGERS: readonly SwitchDownTrigger[] = Object.freeze([ENTITY_READ_TRIGGER_V1]);

/** Per-domain classification consumed by the trigger. Declared next to each adapter; not part of its digest. */
export interface EntityReadClassification {
  /** Adapter id (`tau2-retail`, ..., `bfcl-v4-multi-turn`). */
  readonly domainId: string;
  /** Every agent tool name of the domain (read ∪ write ∪ transfer ∪ other). */
  readonly toolUniverse: readonly string[];
  /** Reads that resolve the acting customer/user; empty = the domain has no identity step. */
  readonly identityTools: readonly string[];
  /** Reads that return a stateful entity record the task acts on. Must be a subset of the domain's read tools. */
  readonly entityReadTools: readonly string[];
}

export const ENTITY_READ_REGISTRY_V1: readonly EntityReadClassification[] = Object.freeze([
  RETAIL_ENTITY_READ,
  AIRLINE_ENTITY_READ,
  TELECOM_ENTITY_READ,
  BFCL_ENTITY_READ,
]);

export interface EntityTriggerState {
  /** Domains whose universe contains every tool seen so far (registry order). */
  readonly candidates: readonly string[];
  /** Candidate domains with a clean identity-tool result seen. */
  readonly identityResolved: readonly string[];
  /** Candidate domains with a clean entity-read result seen. */
  readonly entityRead: readonly string[];
}

export function initialEntityTriggerState(registry: readonly EntityReadClassification[] = ENTITY_READ_REGISTRY_V1): EntityTriggerState {
  return Object.freeze({ candidates: Object.freeze(registry.map((d) => d.domainId)), identityResolved: Object.freeze([]), entityRead: Object.freeze([]) });
}

export function isEntityTriggerState(value: unknown): value is EntityTriggerState {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  const strs = (x: unknown): boolean => Array.isArray(x) && x.every((s) => typeof s === "string");
  return strs(v.candidates) && strs(v.identityResolved) && strs(v.entityRead);
}

/** Fold one window of settled results into the sticky state. Malformed state fails closed (no candidates). */
export function observeEntityReads(
  state: EntityTriggerState,
  results: readonly RecentToolResult[],
  registry: readonly EntityReadClassification[] = ENTITY_READ_REGISTRY_V1,
): EntityTriggerState {
  if (!isEntityTriggerState(state)) return Object.freeze({ candidates: Object.freeze([]), identityResolved: Object.freeze([]), entityRead: Object.freeze([]) });
  const byId = new Map(registry.map((d) => [d.domainId, d]));
  const candidates = state.candidates.filter((id) => {
    const d = byId.get(id);
    return d !== undefined && results.every((r) => d.toolUniverse.includes(r.toolName));
  });
  const identity = new Set(state.identityResolved.filter((id) => candidates.includes(id)));
  const entity = new Set(state.entityRead.filter((id) => candidates.includes(id)));
  for (const id of candidates) {
    const d = byId.get(id)!;
    for (const r of results) {
      if (r.isError) continue;
      if (d.identityTools.includes(r.toolName)) identity.add(id);
      if (d.entityReadTools.includes(r.toolName)) entity.add(id);
    }
  }
  const ordered = (s: Set<string>): readonly string[] => Object.freeze(candidates.filter((id) => s.has(id)));
  return Object.freeze({ candidates: Object.freeze(candidates), identityResolved: ordered(identity), entityRead: ordered(entity) });
}

/** True iff the candidate set is non-empty and every candidate has its entity read (and identity, when declared). */
export function entityTriggerFired(
  state: EntityTriggerState,
  registry: readonly EntityReadClassification[] = ENTITY_READ_REGISTRY_V1,
): boolean {
  if (!isEntityTriggerState(state) || state.candidates.length === 0) return false;
  const byId = new Map(registry.map((d) => [d.domainId, d]));
  return state.candidates.every((id) => {
    const d = byId.get(id);
    if (d === undefined || !state.entityRead.includes(id)) return false;
    return d.identityTools.length === 0 || state.identityResolved.includes(id);
  });
}
