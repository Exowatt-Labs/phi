/**
 * Pre-commit write gate (WRITE-GATE v1): pure classification of one proposed
 * assistant tool batch, before any call in it executes.
 *
 * Motivation: docs/research/2026-10-05-sonnet-harm-tasks.md (task 27 — every
 * sonnet effort issues `return_delivered_order_items` and
 * `exchange_delivered_order_items` on one delivered order in ONE parallel
 * batch; a post-error escalation arrives after the irreversible return).
 *
 * Privacy: the signal carries tool names, counts, booleans and per-call
 * argument digests only. Order/reservation ids are compared in memory and
 * never returned.
 */

import type { ExactAction } from "../contracts/core.ts";
import { digestOf } from "../contracts/digest.ts";
import { WRITE_GATE_TOOL_TABLE_ID, writeGateRules, type WriteGateParams, type WriteGateRule } from "./gate-params.ts";
import { isDbWriteTool, TAU2_ITEM_SWAP_WRITE_TOOLS, type ContextWriteSignal } from "./write-verify.ts";

export { WRITE_GATE_TOOL_TABLE_ID };

/** Frozen τ² write-tool table, by domain, as name prefixes (or exact names). */
export const TAU2_WRITE_TOOL_TABLE = Object.freeze({
  id: WRITE_GATE_TOOL_TABLE_ID,
  retail: Object.freeze(["return_", "exchange_", "modify_", "cancel_"]),
  airline: Object.freeze(["book_", "cancel_", "update_", "send_certificate"]),
});

/** R1c terminal retail writes (exact names): any two on one order, or a cancel plus any write, fire. */
const TERMINAL_WRITE_TOOLS = Object.freeze(["return_delivered_order_items", "exchange_delivered_order_items", "cancel_pending_order"]);
const CANCEL_WRITE_TOOL = "cancel_pending_order";

/** Argument keys that name the entity a write mutates. */
const ENTITY_KEYS = Object.freeze(["order_id", "reservation_id"]);

/**
 * Frozen text returned as the blocked result of EVERY call in a held batch.
 * The model sees it in the next LLM call (on the escalated action).
 */
export const WRITE_GATE_BLOCK_REASON =
  "Held before execution by the pre-commit write gate: no call in this batch ran and nothing was changed. "
  + "The batch is being re-planned. Do not issue a return and an exchange on the same order, or two write "
  + "actions on one order/reservation, in one batch; confirm the intended single action with the user first.";

export const WRITE_GATE_BLOCK_REASON_DIGEST = digestOf(WRITE_GATE_BLOCK_REASON);

/**
 * Frozen held-call text when only `identity_item_swap` fired (policy.md:112,132:
 * a new item must be the same product with a different option). The generic
 * text above stays byte-identical for every earlier rule.
 */
export const WRITE_GATE_IDENTITY_SWAP_BLOCK_REASON =
  "Held before execution by the pre-commit write gate: no call in this batch ran and nothing was changed. "
  + "The batch is being re-planned. An exchange or modification lists a new item id that is identical to an item "
  + "it replaces; each new item must be the same product with a different option. Re-check the product's item "
  + "options and confirm the intended new item with the user first.";

export const WRITE_GATE_IDENTITY_SWAP_BLOCK_REASON_DIGEST = digestOf(WRITE_GATE_IDENTITY_SWAP_BLOCK_REASON);

/**
 * Frozen held-call text when only COMBO-V3 rules fired (`any_write`,
 * `item_swap_write`, `write_after_human_request`, `variant_not_in_confirmation`).
 * Earlier rules keep their byte-identical texts.
 */
export const WRITE_GATE_VERIFY_BLOCK_REASON =
  "Held before execution by the pre-commit write gate: no call in this batch ran and nothing was changed. "
  + "The batch is being re-planned. Re-read the conversation before writing: if the user asked for a human agent "
  + "or representative, transfer instead of making changes; for an item exchange or modification, make sure the "
  + "exact new item (id and price) is the one you last confirmed with the user.";

export const WRITE_GATE_VERIFY_BLOCK_REASON_DIGEST = digestOf(WRITE_GATE_VERIFY_BLOCK_REASON);

/**
 * Frozen held-call text when only `unshown_variant_alternatives` fired
 * (docs/research/2026-10-06-task60-mining.md): re-present, do not re-confirm.
 */
export const WRITE_GATE_UNSHOWN_VARIANTS_BLOCK_REASON =
  "Held before execution by the pre-commit write gate: no call in this batch ran and nothing was changed. "
  + "The batch is being re-planned. Several available variants satisfy the change the user asked for, but only one "
  + "was presented. Before writing, list every available variant that meets the user's stated requirements "
  + "(item id, options, price) and let the user choose; do not pick or recommend one on the user's behalf.";

export const WRITE_GATE_UNSHOWN_VARIANTS_BLOCK_REASON_DIGEST = digestOf(WRITE_GATE_UNSHOWN_VARIANTS_BLOCK_REASON);

const VERIFY_RULES: readonly WriteGateRule[] = Object.freeze(["any_write", "item_swap_write", "write_after_human_request", "variant_not_in_confirmation"]);

/** Item-replacing writes whose `new_item_ids` must differ from the `item_ids` they replace (fc0055 retail tools.py). */
const ITEM_SWAP_WRITE_TOOLS = Object.freeze(["exchange_delivered_order_items", "modify_pending_order_items"]);

export function isWriteTool(name: string): boolean {
  return [...TAU2_WRITE_TOOL_TABLE.retail, ...TAU2_WRITE_TOOL_TABLE.airline].some((prefix) => name.startsWith(prefix));
}

/** Phi assistant-message content block shape (`toolCall`), read structurally. */
export interface ProposedToolCallBlock {
  readonly type?: string;
  readonly id?: string;
  readonly name?: string;
  readonly arguments?: unknown;
}

export interface ProposedBatchSignal {
  readonly toolCallIds: readonly string[];
  readonly tools: readonly string[];
  readonly writeTools: readonly string[];
  readonly writeCount: number;
  /**
   * Two or more writes target one order/reservation id; or a return and an
   * exchange are both proposed and some write lacks an entity id (conservative).
   */
  readonly sameOrderMultiWrite: boolean;
  readonly sameOrderEvidence: "shared_entity_id" | "return_exchange_missing_entity_id" | "none";
  /**
   * R1c: one entity id carries two or more terminal writes (return/exchange/
   * cancel), or a cancel plus any other write. Shared ids only (no missing-id
   * fallback).
   */
  readonly sameOrderTerminalPair: boolean;
  /**
   * `identity_item_swap`: an exchange/modify call whose `new_item_ids` shares an
   * id with its own `item_ids` (position-wise or set intersection).
   */
  readonly identityItemSwap: boolean;
  /** `any_write`: calls from the explicit τ² DB-write list (`TAU2_DB_WRITE_TOOLS`), not name prefixes. */
  readonly dbWriteCount: number;
  /** `item_swap_write`: the batch contains an exchange_delivered_order_items / modify_pending_order_items call. */
  readonly itemSwapWrite: boolean;
  /** Per-call canonical-JSON argument digests; `null` when not serializable. */
  readonly argsDigests: readonly (string | null)[];
}

function entityOf(args: unknown): string | null {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return null;
  const record = args as Record<string, unknown>;
  for (const key of ENTITY_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return `${key}:${value.trim()}`;
    // τ² ids are strings, but a model may emit a bare number; 1001 and "1001" name one entity.
    if (typeof value === "number" && Number.isFinite(value)) return `${key}:${String(value)}`;
  }
  return null;
}

function idList(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((id) => typeof id === "string" && id.trim() !== "" ? [id.trim()]
    : typeof id === "number" && Number.isFinite(id) ? [String(id)] : []);
}

/** One exchange/modify call whose replacement list repeats an id it replaces. Ids are compared in memory only. */
function isIdentityItemSwap(call: ProposedToolCallBlock): boolean {
  if (!ITEM_SWAP_WRITE_TOOLS.includes(call.name!)) return false;
  const args = call.arguments;
  if (typeof args !== "object" || args === null || Array.isArray(args)) return false;
  const record = args as Record<string, unknown>;
  const replaced = new Set(idList(record.item_ids));
  return idList(record.new_item_ids).some((id) => replaced.has(id));
}

function argsDigest(args: unknown): string | null {
  try {
    return digestOf(args ?? null);
  } catch {
    return null;
  }
}

/** Classify the proposed batch carried by one completed assistant message. */
export function proposedBatchSignal(assistantMessage: { readonly content?: readonly ProposedToolCallBlock[] | unknown }): ProposedBatchSignal {
  const content = Array.isArray(assistantMessage.content) ? assistantMessage.content as ProposedToolCallBlock[] : [];
  const calls = content.filter((block) => block?.type === "toolCall" && typeof block.id === "string" && typeof block.name === "string");
  const writes = calls.filter((call) => isWriteTool(call.name!));
  const entities = writes.map((call) => entityOf(call.arguments));
  const seen = new Set<string>();
  let shared = false;
  for (const entity of entities) {
    if (entity === null) continue;
    if (seen.has(entity)) shared = true;
    seen.add(entity);
  }
  const perEntity = new Map<string, { writes: number; terminals: number; cancels: number }>();
  writes.forEach((call, i) => {
    const entity = entities[i];
    if (entity === null || entity === undefined) return;
    const row = perEntity.get(entity) ?? { writes: 0, terminals: 0, cancels: 0 };
    row.writes += 1;
    if (TERMINAL_WRITE_TOOLS.includes(call.name!)) row.terminals += 1;
    if (call.name === CANCEL_WRITE_TOOL) row.cancels += 1;
    perEntity.set(entity, row);
  });
  const terminalPair = [...perEntity.values()].some((row) => row.terminals >= 2 || (row.cancels >= 1 && row.writes >= 2));
  const hasReturn = writes.some((call) => call.name!.startsWith("return_"));
  const hasExchange = writes.some((call) => call.name!.startsWith("exchange_"));
  const missingEntity = entities.some((entity) => entity === null);
  const evidence = shared
    ? "shared_entity_id" as const
    : hasReturn && hasExchange && missingEntity ? "return_exchange_missing_entity_id" as const : "none" as const;
  return Object.freeze({
    toolCallIds: Object.freeze(calls.map((call) => call.id!)),
    tools: Object.freeze(calls.map((call) => call.name!)),
    writeTools: Object.freeze(writes.map((call) => call.name!)),
    writeCount: writes.length,
    sameOrderMultiWrite: evidence !== "none",
    sameOrderEvidence: evidence,
    sameOrderTerminalPair: terminalPair,
    identityItemSwap: writes.some(isIdentityItemSwap),
    dbWriteCount: calls.filter((call) => isDbWriteTool(call.name!)).length,
    itemSwapWrite: calls.some((call) => TAU2_ITEM_SWAP_WRITE_TOOLS.includes(call.name!)),
    argsDigests: Object.freeze(calls.map((call) => argsDigest(call.arguments))),
  });
}

/**
 * Transcript rules need `context` (from `contextWriteSignal` in ./write-verify.ts);
 * without it they do not fire (abstain), so message-only callers are unchanged.
 */
function ruleFires(signal: ProposedBatchSignal, rule: WriteGateRule, context?: ContextWriteSignal): boolean {
  switch (rule) {
    case "same_order_return_exchange":
      return signal.writeCount >= 2 && signal.sameOrderMultiWrite;
    case "multi_write_ge_2":
      return signal.writeCount >= 2;
    case "same_order_terminal_pair":
      return signal.writeCount >= 2 && signal.sameOrderTerminalPair;
    case "identity_item_swap":
      return signal.identityItemSwap;
    case "any_write":
      return signal.dbWriteCount >= 1;
    case "item_swap_write":
      return signal.itemSwapWrite;
    case "write_after_human_request":
      return context?.writeAfterHumanRequest === true;
    case "variant_not_in_confirmation":
      return context?.variantNotInConfirmation === true;
    case "unshown_variant_alternatives":
      return context?.unshownVariantAlternatives === true;
  }
}

/** The declared rules that fire on this batch, in declaration order. */
export function firedWriteGateRules(
  signal: ProposedBatchSignal,
  rules: WriteGateRule | readonly WriteGateRule[],
  context?: ContextWriteSignal,
): readonly WriteGateRule[] {
  return Object.freeze((typeof rules === "string" ? [rules] : rules).filter((rule) => ruleFires(signal, rule, context)));
}

/** The declared rule (or any-of rule set): true means hold the whole batch before any call executes. */
export function shouldBlockBatch(signal: ProposedBatchSignal, rules: WriteGateRule | readonly WriteGateRule[], context?: ContextWriteSignal): boolean {
  return firedWriteGateRules(signal, rules, context).length > 0;
}

/** Held-call text: the identity-swap text only when that is the sole rule that fired. */
export function writeGateBlockReason(fired: readonly WriteGateRule[]): string {
  if (fired.length > 0 && fired.every((rule) => rule === "identity_item_swap")) return WRITE_GATE_IDENTITY_SWAP_BLOCK_REASON;
  if (fired.length > 0 && fired.every((rule) => rule === "unshown_variant_alternatives")) return WRITE_GATE_UNSHOWN_VARIANTS_BLOCK_REASON;
  if (fired.length > 0 && fired.every((rule) => VERIFY_RULES.includes(rule))) return WRITE_GATE_VERIFY_BLOCK_REASON;
  return WRITE_GATE_BLOCK_REASON;
}

/** Digest of a frozen held-call text (for the `pre_commit_block` row). */
export function writeGateBlockReasonDigest(reason: string): string {
  return reason === WRITE_GATE_IDENTITY_SWAP_BLOCK_REASON ? WRITE_GATE_IDENTITY_SWAP_BLOCK_REASON_DIGEST
    : reason === WRITE_GATE_VERIFY_BLOCK_REASON ? WRITE_GATE_VERIFY_BLOCK_REASON_DIGEST
    : reason === WRITE_GATE_UNSHOWN_VARIANTS_BLOCK_REASON ? WRITE_GATE_UNSHOWN_VARIANTS_BLOCK_REASON_DIGEST
    : WRITE_GATE_BLOCK_REASON_DIGEST;
}

function v3ReasonSuffix(rules: readonly WriteGateRule[], signal: ProposedBatchSignal, context: ContextWriteSignal | undefined): string {
  const parts: string[] = [];
  if (rules.includes("any_write")) parts.push(`dbWrites ${signal.dbWriteCount}`);
  if (rules.includes("item_swap_write")) parts.push(`itemSwapWrite ${signal.itemSwapWrite}`);
  if (rules.includes("write_after_human_request") || rules.includes("variant_not_in_confirmation")) {
    parts.push(context === undefined ? "context absent"
      : `humanRequest ${context.writeAfterHumanRequest}, confirmMismatch ${context.variantNotInConfirmation}`);
  }
  if (rules.includes("unshown_variant_alternatives")) {
    parts.push(context === undefined ? "context absent" : `unshownAlternatives ${context.unshownVariantAlternatives}`);
  }
  return parts.length === 0 ? "" : `, ${parts.join(", ")}`;
}

export type WriteGateDecision =
  | { readonly kind: "pass"; readonly reason: string }
  | { readonly kind: "block"; readonly reason: string; readonly firedRules: readonly WriteGateRule[] };

/**
 * Full gate decision for one batch: disabled / frontier-current / budget
 * exhausted pass before the rule is consulted.
 */
export function decideWriteGate(input: {
  readonly params: WriteGateParams;
  readonly current: ExactAction;
  readonly signal: ProposedBatchSignal;
  readonly blocksSoFar: number;
  /** Transcript verdicts for the COMBO-V3 rules; absent = those rules abstain. */
  readonly context?: ContextWriteSignal;
}): WriteGateDecision {
  const { params, current, signal, context } = input;
  if (!params.enabled) return { kind: "pass", reason: "write gate disabled by params" };
  if (current.providerId === params.escalateTo.providerId && current.modelId === params.escalateTo.modelId
    && current.effort === params.escalateTo.effort) {
    return { kind: "pass", reason: "escalation target is already current; nothing to re-plan on" };
  }
  if (input.blocksSoFar >= params.maxBlocksPerCell) {
    return { kind: "pass", reason: `maxBlocksPerCell ${params.maxBlocksPerCell} reached; gating refused` };
  }
  const rules = writeGateRules(params);
  const label = rules.length === 1 ? `rule ${rules[0]}` : `rules [${rules.join(", ")}]`;
  const fired = firedWriteGateRules(signal, rules, context);
  if (fired.length === 0) {
    return { kind: "pass", reason: `${label} did not fire (writes ${signal.writeCount}, sameOrder ${signal.sameOrderMultiWrite}, terminalPair ${signal.sameOrderTerminalPair}${rules.includes("identity_item_swap") ? `, identitySwap ${signal.identityItemSwap}` : ""}${v3ReasonSuffix(rules, signal, context)})` };
  }
  return {
    kind: "block",
    reason: `${label} fired${rules.length === 1 ? "" : ` (${fired.join(", ")})`} (writes ${signal.writeCount}, sameOrder ${signal.sameOrderEvidence}, terminalPair ${signal.sameOrderTerminalPair}${rules.includes("identity_item_swap") ? `, identitySwap ${signal.identityItemSwap}` : ""}${v3ReasonSuffix(rules, signal, context)})`,
    firedRules: fired,
  };
}
