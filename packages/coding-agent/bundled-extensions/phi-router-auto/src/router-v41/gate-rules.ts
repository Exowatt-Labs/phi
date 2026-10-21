/**
 * OWNER: gate builder. Deterministic commit-gate rules for v4.1 (design v4.1 step 2; screen note §10 D, §11).
 * Thin adapters over existing machinery; no rule logic is re-implemented except T3, which exists only as an
 * offline replay (scripts/gate-rules-replay.ts `t3RepeatedIdentityAsk`) and is ported here (src must not import scripts).
 */

import { checkArgGrounding, fieldDomainsFromContext, redactFindings } from "../continuity/arg-grounding.ts";
import { phasesOf, type DomainAdapter, type StepEvent } from "../continuity/step-phase.ts";
import { proposedBatchSignal } from "../continuity/write-gate.ts";
import type { WriteVerifyContext } from "../continuity/write-verify.ts";
import type { JsonValue, LocatedReason, ToolSemanticKind } from "./types.ts";

export interface BatchCall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly arguments: unknown;
}

export interface RuleResult {
  /** `unknown` when the inputs could not be evaluated (never treated as a pass by the caller's logging). */
  readonly fired: boolean | "unknown";
  readonly located?: LocatedReason;
  /** Redacted evidence: ids compared / arg paths, never argument values or tool results. */
  readonly fields: Readonly<Record<string, JsonValue>>;
}

export const RULE_CHECK_VERSIONS = Object.freeze({
  S8: "write-gate/identity_item_swap",
  arg_grounding: "arg-grounding/near_variant_v2",
  repeated_identity_ask: "gate-rules-replay/t3-v1",
  transfer_pending_writes: "router-v41/transfer-pending-writes-v1",
} as const);

/** Phi assistant-content shape the existing write-gate / arg-grounding helpers read. */
export function batchAsAssistantContent(batch: readonly BatchCall[]): { readonly content: readonly { type: "toolCall"; id: string; name: string; arguments: unknown }[] } {
  return { content: batch.map((c) => ({ type: "toolCall" as const, id: c.toolCallId, name: c.toolName, arguments: c.arguments })) };
}

function ids(v: unknown): Set<string> {
  if (!Array.isArray(v)) return new Set();
  return new Set(v.flatMap((x) => typeof x === "string" && x.trim() !== "" ? [x.trim()] : typeof x === "number" && Number.isFinite(x) ? [String(x)] : []));
}

const ALT_MAX_VALUES = 5;
const ALT_VALUE_MAX = 40;

function levenshtein(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur.push(Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    prev = cur;
  }
  return prev[b.length]!;
}

const shortValue = (v: string): string => (v.length > ALT_VALUE_MAX ? `${v.slice(0, ALT_VALUE_MAX - 1)}…` : v);

/** S8: `proposedBatchSignal(...).identityItemSwap` decides; the location is the first call repeating a replaced id. */
export function identityItemSwapRule(batch: readonly BatchCall[], context?: WriteVerifyContext): RuleResult {
  if (!proposedBatchSignal(batchAsAssistantContent(batch)).identityItemSwap) return { fired: false, fields: {} };
  const hit = batch.find((c) => {
    const a = c.arguments as Record<string, unknown> | null;
    if (typeof a !== "object" || a === null) return false;
    const replaced = ids(a.item_ids);
    return [...ids(a.new_item_ids)].some((x) => replaced.has(x));
  }) ?? batch[0]!;
  const replaced = ids((hit.arguments as Record<string, unknown>)?.item_ids);
  const eligible = context === undefined ? [] : (fieldDomainsFromContext(context).get("item_id")?.values ?? []).filter((v) => !replaced.has(v)).slice(0, ALT_MAX_VALUES).map(shortValue);
  const base = "choose a new_item_ids entry that differs from the item being replaced (item_ids)";
  const allowedAlternative = eligible.length === 0 ? base : `${base}; eligible item ids seen in tool results: ${eligible.join(", ")}`;
  return { fired: true, located: { checkId: "S8", toolCallId: hit.toolCallId, argPath: "new_item_ids", allowedAlternative }, fields: { toolName: hit.toolName } };
}

/** arg_grounding: `checkArgGrounding(batch, ctx, "near_variant_v2")`; evidence keeps `redactFindings` only. */
export function argGroundingRule(batch: readonly BatchCall[], context: WriteVerifyContext): RuleResult {
  const check = checkArgGrounding(batchAsAssistantContent(batch), context, "near_variant_v2");
  if (check.findings.length === 0) return { fired: false, fields: {} };
  const first = check.findings[0]!;
  const nearest = (fieldValues: readonly string[], proposed: string): string[] =>
    fieldValues.map((v, i) => ({ v, i, d: levenshtein(v, proposed) })).sort((x, y) => x.d - y.d || x.i - y.i).slice(0, 3).map((x) => shortValue(x.v));
  const grounded = nearest(fieldDomainsFromContext(context).get(first.field)?.values ?? [], first.proposed);
  const allowedAlternative = grounded.length === 0 ? undefined : `use a value for ${first.field} already shown in tool results: ${grounded.join(", ")}`;
  const findings = redactFindings(check.findings).map((f) => ({ toolName: f.toolName, argPath: f.argPath, kind: f.kind }));
  return {
    fired: true,
    located: { checkId: "arg_grounding", toolCallId: first.toolCallId ?? batch[0]!.toolCallId, argPath: first.argPath, ...(allowedAlternative === undefined ? {} : { allowedAlternative }) },
    fields: { findings },
  };
}

const IDENTITY_ASK = /(last|first|full) name|zip|email/i;
const IDENTITY_LOOKUP_TOOLS: readonly string[] = ["find_user_id_by_name_zip", "find_user_id_by_email"];

/**
 * T3 repeated identity ask (port of `t3RepeatedIdentityAsk`): `pendingText` is an identity ask (name/zip/email)
 * and ≥ 2 earlier assistant identity asks occurred with no find_user_id lookup yet. `history` = events before
 * the pending text turn. The retail lookup tool names are part of the frozen replay semantics.
 */
export function repeatedIdentityAsk(history: readonly StepEvent[], pendingText: string): boolean {
  let authed = false;
  let asks = 0;
  for (const e of history) {
    if (e.kind !== "assistant") continue;
    if (e.toolCalls.some((c) => IDENTITY_LOOKUP_TOOLS.includes(c.name))) authed = true;
    if (!authed && e.text !== "" && IDENTITY_ASK.test(e.text)) asks += 1;
  }
  return !authed && pendingText !== "" && IDENTITY_ASK.test(pendingText) && asks >= 2;
}

/**
 * transfer_pending_writes (unscreened, default off): the batch carries a terminal call while a write the agent
 * asked the user to confirm is still pending (§34.1 `pending_write_intent` over the history before the batch),
 * or alongside an irreversible call in the same batch. Phase `unknown` → fired `unknown`.
 */
export function transferPendingWritesRule(
  batch: readonly BatchCall[],
  history: readonly StepEvent[],
  adapter: DomainAdapter,
  semanticOf: (toolName: string) => ToolSemanticKind,
): RuleResult {
  const terminal = batch.find((c) => semanticOf(c.toolName) === "terminal");
  if (terminal === undefined) return { fired: false, fields: {} };
  const located: LocatedReason = { checkId: "transfer_pending_writes", toolCallId: terminal.toolCallId, argPath: "$", nextRequiredAction: "confirm or complete the pending write before transferring" }; // the whole call: no single argument is at fault
  if (batch.some((c) => semanticOf(c.toolName) === "irreversible")) return { fired: true, located, fields: { cause: "write_in_same_batch" } };
  const pending = phasesOf(history, adapter).pending_write_intent;
  if (pending === "unknown") return { fired: "unknown", fields: { cause: "pending_write_intent_unknown" } };
  return pending ? { fired: true, located, fields: { cause: "pending_write_intent" } } : { fired: false, fields: {} };
}
