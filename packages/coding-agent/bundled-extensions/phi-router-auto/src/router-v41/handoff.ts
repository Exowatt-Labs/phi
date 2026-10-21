/**
 * OWNER: ladder+handoff builder. Structured handoff note appended at escalation (design v4.1 step 3 and §1 [H];
 * SPEC §17.1). Appended, never replacing history; ≤ 400 estimated tokens; user/custom role, never assistant.
 *
 * Intended call site (arms/integration builder): `escalateHeldBatch` in extensions/experimental-continuation-gate.ts,
 * on a ladder `escalate` decision only:
 *   const rendered = renderHandoffNote(buildHandoffNote({verdict, heldBatch, proposedBy, history, toolResults, priorFlags}));
 *   const { message, options } = handoffSteerMessage(rendered);
 *   pi.sendMessage(message, options);            // appended steer; the history is untouched
 * and record `rendered.digest` as the ladder row's `handoffNoteDigest`. Both builders throw (fail closed) on a
 * contract violation; the caller then appends nothing and logs `handoffNoteDigest: null`.
 *
 * Content discipline: no raw transcript. Facts are re-rendered from parsed ledger records (`buildLedger`),
 * effects and obligations from `buildCommitmentFrontier`; user/assistant text and raw tool results never appear.
 * Held-call arguments appear as canonical JSON (they go to the task model, not to Jev; ambiguity 8).
 */

import type { ExactAction } from "../contracts/core.ts";
import { canonicalJson, digestOf } from "../contracts/digest.ts";
import type { StepEvent } from "../continuity/step-phase.ts";
import type { ObservedToolResult } from "../continuity/handoff-note.ts";
import { buildLedger, type LedgerRecord } from "../continuity/ledger-steer.ts";
import { buildCommitmentFrontier } from "../continuity/checked-execution.ts";
import { assertRenderedHandoffNote, parseHandoffNote } from "./parse.ts";
import {
  HANDOFF_NOTE_MAX_TOKENS,
  HANDOFF_NOTE_SCHEMA,
  HANDOFF_NOTE_V41_CUSTOM_TYPE,
  type ConfirmedFact,
  type GateCheckId,
  type GateVerdict,
  type HandoffNoteV41,
  type RenderedHandoffNote,
} from "./types.ts";
import type { HeldCall } from "./gate.ts";

type Flag = Extract<GateVerdict, { kind: "flag" }>;

export interface HandoffInput {
  readonly verdict: Flag;
  readonly heldBatch: readonly HeldCall[];
  readonly proposedBy: ExactAction;
  readonly history: readonly StepEvent[];
  readonly toolResults: readonly ObservedToolResult[];
  /** Earlier flagged attempts in this request (from the ladder state / decision log). */
  readonly priorFlags: readonly Flag[];
}

// ---------------------------------------------------------------- build

const CHECK_TEXT: Readonly<Record<GateCheckId, string>> = Object.freeze({
  E1: "a user message asks for a human agent or transfer",
  W1: "the user may not have explicitly confirmed this action",
  W2: "an argument may not be grounded in the conversation",
  S8: "an item or identity id looks swapped with another id from the conversation",
  arg_grounding: "an argument is a near-variant of a value in the conversation, not the value itself",
  repeated_identity_ask: "the reply asks again for identity details already given",
  transfer_pending_writes: "a transfer was proposed while writes are still pending",
  error_signal: "tool calls keep returning visible errors",
  trajectory_judge: "a trajectory check judged the run stuck without a change of approach",
  prefinish: "a pre-finish check flagged the result as unverified",
  obligation_ledger: "an obligation stated in the task looks unmet by the final state",
  coding_destructive: "the pending coding command is destructive or reaches outside the task checkout",
  CG1: "the pending coding command may not serve the issue",
  CG2: "the pending coding command may destroy work that is still needed",
  CG3: "the pending coding command may affect something outside the task checkout",
  step_facts: "step checks read repeated failures or repeated steps without progress",
});

function reasonSummary(v: Flag): string {
  const e = v.evidence;
  const score = e.score !== undefined && e.threshold !== undefined ? `, concern ${e.score} > ${e.threshold}` : "";
  if (e.checkId === null) return `Commit check gave no usable answer (${e.jevFailure ?? "unknown"}); held fail-closed.`;
  return `Gate check ${e.checkId} (${v.source}${score}): ${CHECK_TEXT[e.checkId]}.`;
}

function argumentsJson(args: unknown): string {
  if (typeof args === "string") {
    let parsed: unknown;
    try { parsed = JSON.parse(args); } catch { return canonicalJson(args); }
    return canonicalJson(parsed);
  }
  return canonicalJson(args);
}

function money(p: number | null): string {
  return p === null ? "price unknown" : `$${p}`;
}

function factOf(r: LedgerRecord): string {
  switch (r.type) {
    case "user": return `user id ${r.userId}`;
    case "reservations": return `reservation ids ${r.ids.join(", ")}`;
    case "order":
      if (r.status === null && r.items.length === 0) return `order ${r.orderId} exists (details not read)`;
      return `order ${r.orderId}: status ${r.status ?? "unknown"}; items ${r.items.map((i) => `${i.itemId} ${[i.name ?? "?", ...i.options].join("/")} ${money(i.price)}`).join("; ")}`;
    case "product": {
      const avail = r.variants.filter((v) => v.available === true);
      return `product ${r.productId} ${r.name ?? "?"}: ${r.variants.length} variants, available ${avail.map((v) => `${v.itemId} ${v.options.join("/")} ${money(v.price)}`).join("; ") || "none"}`;
    }
  }
}

const ID_LIKE = /^[A-Za-z0-9_#\-]{4,64}$/;

/** Id-like argument leaves (path, value) in key order; numbers count as ids only when integral. */
function idLeaves(value: unknown, path: string, out: [string, string][]): void {
  if (typeof value === "string") { if (ID_LIKE.test(value) && /\d/.test(value)) out.push([path, value]); return; }
  if (typeof value === "number") { if (Number.isInteger(value) && String(value).length >= 4) out.push([path, String(value)]); return; }
  if (Array.isArray(value)) { value.forEach((v, i) => idLeaves(v, `${path}[${i}]`, out)); return; }
  if (typeof value === "object" && value !== null) for (const k of Object.keys(value).sort()) idLeaves((value as Record<string, unknown>)[k], path === "" ? k : `${path}.${k}`, out);
}

function toolNameOf(history: readonly StepEvent[], toolCallId: string): string | null {
  for (const ev of history) if (ev.kind === "assistant") for (const c of ev.toolCalls) if (c.id === toolCallId) return c.name;
  return null;
}

/** Structured note from typed inputs only; validated by the contract parser (fail closed). */
export function buildHandoffNote(input: HandoffInput): HandoffNoteV41 {
  const held = input.heldBatch.map((h) => ({
    toolCallId: h.toolCallId, toolName: h.toolName, argumentsJson: argumentsJson(h.arguments),
    status: "NOT_EXECUTED" as const, verification: "UNVERIFIED" as const, proposedBy: input.proposedBy,
  }));

  const ledger = buildLedger(input.toolResults);
  const facts: ConfirmedFact[] = ledger.records.map((r) => {
    const src = ledger.sources.get(r.key) ?? [];
    return { fact: factOf(r), source: { kind: "tool_result", ref: src[src.length - 1] ?? "unknown" }, verified: true };
  });

  // An id-like held argument is unverified when no successful tool result and no user turn contains it.
  const seen = [
    ...input.toolResults.filter((r) => !r.isError).map((r) => r.text),
    ...input.history.flatMap((e) => (e.kind === "user" ? [e.text] : [])),
  ];
  const claims: string[] = [];
  for (const h of input.heldBatch) {
    let args: unknown = h.arguments;
    if (typeof args === "string") { try { args = JSON.parse(args); } catch { /* opaque string: no leaves */ } }
    const leaves: [string, string][] = [];
    idLeaves(args, "", leaves);
    for (const [path, value] of leaves) {
      if (seen.some((t) => t.includes(value))) continue;
      const c = `${h.toolCallId} ${h.toolName} argument ${path || "(root)"}=${value} not seen in any tool result or user turn`;
      if (!claims.includes(c)) claims.push(c);
    }
  }

  const frontier = buildCommitmentFrontier(input.history);
  const effects = frontier.realized.map((r) => ({ toolCallId: r.toolCallId ?? "unknown", toolName: r.toolName, summary: "completed without error" }));
  const obligations = frontier.obligations.map((o) => o.kind === "human_transfer"
    ? "the user asked for a human agent and no transfer has completed"
    : `order ${o.orderId}: the last assistant message named items ${o.itemIds.join(", ")}`);

  const failed = input.priorFlags.map((f) => {
    const names = [...new Set(f.evidence.heldToolCallIds.map((id) => toolNameOf(input.history, id) ?? "unknown"))];
    return { toolName: names.join(",") || "unknown", checkId: f.evidence.checkId, summary: reasonSummary(f) };
  });

  return parseHandoffNote({
    schema: HANDOFF_NOTE_SCHEMA,
    held_action: held,
    reason: { failureClass: input.verdict.failureClass, checkId: input.verdict.evidence.checkId, source: input.verdict.source, summary: reasonSummary(input.verdict) },
    confirmed_facts: facts,
    claims_unverified: claims,
    executed_effects: effects,
    open_obligations: obligations,
    failed_attempts: failed,
  });
}

// ---------------------------------------------------------------- render

type SectionKey = "confirmed_facts" | "claims_unverified" | "executed_effects" | "open_obligations" | "failed_attempts";

/** Display order. */
const SECTIONS: readonly { readonly key: SectionKey; readonly title: string; readonly noun: string }[] = [
  { key: "confirmed_facts", title: "Confirmed facts (from successful tool results)", noun: "confirmed facts" },
  { key: "claims_unverified", title: "Unverified claims", noun: "unverified claims" },
  { key: "executed_effects", title: "Already executed (do not repeat)", noun: "executed effects" },
  { key: "open_obligations", title: "Open obligations", noun: "open obligations" },
  { key: "failed_attempts", title: "Earlier flagged attempts this request", noun: "failed attempts" },
];
/** Deterministic degradation order: items are dropped from the end of each section, first section first. */
export const HANDOFF_TRUNCATION_ORDER: readonly SectionKey[] = Object.freeze(["confirmed_facts", "failed_attempts", "executed_effects", "claims_unverified", "open_obligations"]);

function lines(note: HandoffNoteV41, key: SectionKey): string[] {
  switch (key) {
    case "confirmed_facts": return note.confirmed_facts.map((f) => `${f.fact} [${f.source.kind} ${f.source.ref}${f.verified ? "" : ", unverified"}]`);
    case "claims_unverified": return [...note.claims_unverified];
    case "executed_effects": return note.executed_effects.map((e) => `${e.toolCallId} ${e.toolName}: ${e.summary}`);
    case "open_obligations": return [...note.open_obligations];
    case "failed_attempts": return note.failed_attempts.map((a) => `${a.toolName} (${a.checkId ?? "no check"}): ${a.summary}`);
  }
}

const spec = (a: ExactAction) => `${a.providerId}/${a.modelId}@${a.effort}`;

function compose(note: HandoffNoteV41, keep: Readonly<Record<SectionKey, number>>, collapse: boolean, argCap: number | null): string {
  const out: string[] = [
    `[Router handoff note ${HANDOFF_NOTE_SCHEMA}: appended context for the model now handling this conversation; the conversation above is unchanged.]`,
    `Held batch: NOT executed, UNVERIFIED (proposed by ${spec(note.held_action[0]!.proposedBy)}; held before any call ran):`,
  ];
  for (const h of note.held_action) {
    const json = argCap !== null && h.argumentsJson.length > argCap
      ? `${h.argumentsJson.slice(0, argCap)}…[truncated ${h.argumentsJson.length - argCap} chars]`
      : h.argumentsJson;
    out.push(`- ${h.toolCallId} ${h.toolName} ${json}`);
  }
  out.push(`Why held (${note.reason.failureClass}): ${note.reason.summary}`);
  const omitted: string[] = [];
  for (const s of SECTIONS) {
    const all = lines(note, s.key);
    if (all.length === 0) continue;
    const k = keep[s.key];
    if (k === 0 && collapse) { omitted.push(`${all.length} ${s.noun}`); continue; }
    out.push(`${s.title}:`);
    for (const l of all.slice(0, k)) out.push(`- ${l}`);
    if (k < all.length) out.push(`- (${all.length - k} more ${s.noun} omitted for length)`);
  }
  if (omitted.length > 0) out.push(`Omitted for length: ${omitted.join(", ")}.`);
  out.push("Next: decide from the conversation. Re-propose a held call only if it is correct; otherwise correct it or ask the user.");
  return out.join("\n");
}

const fits = (content: string) => Math.ceil(content.length / 3) <= HANDOFF_NOTE_MAX_TOKENS;

/**
 * Deterministic render; degrades to fit HANDOFF_NOTE_MAX_TOKENS: (1) drop items from the end of each section in
 * HANDOFF_TRUNCATION_ORDER, leaving an omission count; (2) collapse emptied sections into one counted line;
 * (3) truncate held-call argument JSON with an explicit marker. Never drops a held call. Throws if still over.
 */
export function renderHandoffNote(note: HandoffNoteV41): RenderedHandoffNote {
  const keep = Object.fromEntries(SECTIONS.map((s) => [s.key, lines(note, s.key).length])) as Record<SectionKey, number>;
  let content = compose(note, keep, false, null);
  for (const key of HANDOFF_TRUNCATION_ORDER) {
    while (!fits(content) && keep[key] > 0) { keep[key] -= 1; content = compose(note, keep, false, null); }
  }
  if (!fits(content)) content = compose(note, keep, true, null);
  const longest = Math.max(...note.held_action.map((h) => h.argumentsJson.length));
  for (let cap = longest - 20; !fits(content) && cap >= 20; cap -= 20) content = compose(note, keep, true, cap);
  const estimatedTokens = assertRenderedHandoffNote(content);
  return Object.freeze({ note, content, estimatedTokens, digest: digestOf({ schema: HANDOFF_NOTE_SCHEMA, content }) });
}

/** The exact `pi.sendMessage(message, options)` arguments: an appended steer (custom role → user), never a replacement. */
export function handoffSteerMessage(rendered: RenderedHandoffNote): {
  readonly message: { readonly customType: typeof HANDOFF_NOTE_V41_CUSTOM_TYPE; readonly content: string; readonly display: false };
  readonly options: { readonly deliverAs: "steer" };
} {
  return Object.freeze({
    message: Object.freeze({ customType: HANDOFF_NOTE_V41_CUSTOM_TYPE, content: rendered.content, display: false as const }),
    options: Object.freeze({ deliverAs: "steer" as const }),
  });
}
