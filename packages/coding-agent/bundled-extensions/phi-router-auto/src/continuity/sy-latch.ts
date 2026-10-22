/**
 * SY-LATCH-V2: a faithful port of the NeMo Switchyard escalation router to the Phi
 * continuity gate (docs/research/2026-10-06-switchyard-fair-retest.md).
 *
 * Switchyard (github.com/NVIDIA-NeMo/Switchyard, Apache-2.0; `crates/libsy/src/escalation.rs`,
 * `util/escalation.rs`, `prompts/escalation/{prompt.md,schema.json}`; read in
 * docs/research/2026-10-05-switchyard-deep-dive.md §2) starts every task on a cheap tier, asks a
 * small judge about the *trajectory* after each weak turn, and escalates to the strong tier once
 * `confirmations` (2) consecutive verdicts say `escalate` with fresh evidence and the same category.
 * The latch is one-way and no judge runs after it. A judge that is unavailable preserves the
 * streak (fail-open), it never counts as a decline or as a vote. LangChain's public Switchyard
 * benchmark (langchain.com/blog/switchyard-agent-routing-benchmark) used this router.
 *
 * Port here: the judge runs at each quiescent tool-turn boundary while the cheap action is in force,
 * sees Switchyard's condensed window (system 1,000 chars, first user message 4,000, the last 28
 * messages at 500 chars each, whole view ≤ 18,000), and answers Switchyard's JSON schema. The
 * instruction is Switchyard's prompt with its coding examples replaced by customer-service ones.
 *
 * Transport and accounting reuse src/continuity/write-judge.ts (`ctx.modelRegistry.complete`, the
 * agent's own thinking encoding, rate-card cost) and the extension records the same
 * `pre_commit_judge*` rows that native-cell `settleWriteJudge` settles into the `writeJudge` role.
 * Served identity stays unknown; cost stays unknown unless every usage bucket and a rate are known.
 */
import type { Digest, Evidence, ExactAction } from "../contracts/core.ts";
import { EFFORT_LEVELS, known, unknown } from "../contracts/core.ts";
import { digestOf } from "../contracts/digest.ts";
import type { Tau2CatalogueRateCard } from "../eval/tau2/rate-card.ts";
import {
  WRITE_JUDGE_MAX_DEADLINE_MS,
  WRITE_JUDGE_MAX_OUTPUT_TOKENS,
  writeJudgeCost,
  writeJudgeStreamOptions,
  type WriteJudgeLateUsage,
  type WriteJudgeModelRegistry,
  type WriteJudgeStreamOptions,
  type WriteJudgeUsage,
} from "./write-judge.ts";

export const SY_LATCH_REVISION = "sy-latch-gate/v2" as const;
export const SY_LATCH_JUDGE_SCHEMA = "phi-router.sy-latch-judge.v1" as const;
export const SY_LATCH_INSTRUCTION_REVISION = "switchyard-escalation-tau2-2026-10-06.v1" as const;

export const SY_LATCH_CATEGORIES = ["none", "repetition", "false_progress", "drift", "desperation", "capability_gap"] as const;
export type SyLatchCategory = (typeof SY_LATCH_CATEGORIES)[number];

/** Switchyard defaults (`util/escalation.rs:37-47,132-141`). */
export const SWITCHYARD_WINDOW = Object.freeze({ systemChars: 1000, firstUserChars: 4000, recentMessages: 28, messageChars: 500, totalChars: 18000 });

export interface SyLatchWindow {
  readonly systemChars: number;
  readonly firstUserChars: number;
  readonly recentMessages: number;
  readonly messageChars: number;
  readonly totalChars: number;
}

export interface SyLatchJudgeParams {
  readonly action: ExactAction;
  readonly maxOutputTokens: number;
  readonly deadlineMs: number;
  readonly instructionRevision: typeof SY_LATCH_INSTRUCTION_REVISION;
  readonly window: SyLatchWindow;
}

export interface SyLatchParams {
  readonly revision: typeof SY_LATCH_REVISION;
  readonly enabled: boolean;
  /** Must equal policy.cheapAction: the judge runs only while this action is in force. */
  readonly cheapAction: ExactAction;
  /** Must equal policy.frontierAction: the one-way latch target. */
  readonly strongAction: ExactAction;
  /** Consecutive qualifying escalate verdicts needed to latch (Switchyard `confirmations`). */
  readonly confirmations: number;
  /** Count a vote only when `new_evidence` is true (Switchyard's patched router). */
  readonly requireNewEvidence: boolean;
  /** Restart the streak at 1 when the category changes (Switchyard's patched router). */
  readonly sameCategory: boolean;
  /** Judge calls allowed per cell; further boundaries pass unjudged (streak unchanged). */
  readonly maxJudgeCallsPerCell: number;
  readonly judge: SyLatchJudgeParams;
}

export interface LoadedSyLatch {
  readonly params: SyLatchParams;
  readonly digest: Digest;
}

function rec(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError(`${path} must be an object`);
  return value as Record<string, unknown>;
}

function only(o: Record<string, unknown>, path: string, keys: readonly string[]): void {
  for (const k of Object.keys(o)) if (!keys.includes(k)) throw new TypeError(`${path}.${k} is not a known field`);
}

function posInt(value: unknown, path: string): number {
  if (!Number.isInteger(value) || (value as number) < 1) throw new TypeError(`${path} must be an integer >= 1`);
  return value as number;
}

function action(value: unknown, path: string): ExactAction {
  const a = rec(value, path);
  only(a, path, ["providerId", "modelId", "effort"]);
  for (const f of ["providerId", "modelId", "effort"]) {
    if (typeof a[f] !== "string" || a[f] === "") throw new TypeError(`${path}.${f} must be a non-empty string`);
  }
  if (!(EFFORT_LEVELS as readonly string[]).includes(a.effort as string)) throw new TypeError(`${path}.effort must be one of ${EFFORT_LEVELS.join("|")}`);
  return Object.freeze({ providerId: a.providerId, modelId: a.modelId, effort: a.effort }) as ExactAction;
}

export function sameExactAction(a: ExactAction, b: ExactAction): boolean {
  return a.providerId === b.providerId && a.modelId === b.modelId && a.effort === b.effort;
}

/** Digest of a `syLatch` section without its `digest` field. */
export function syLatchDigest(section: Record<string, unknown>): Digest {
  return digestOf(section);
}

/**
 * Parses the raw params file's top-level `syLatch` section (undefined when absent). The section is
 * bound by its own `digest`; `policy` is the already-parsed continuity policy it must agree with.
 */
export function parseSyLatchSection(raw: unknown, policy: { readonly cheapAction: ExactAction; readonly frontierAction: ExactAction; readonly legalActions: readonly ExactAction[] }): LoadedSyLatch | undefined {
  const top = rec(raw, "params");
  if (top.syLatch === undefined) return undefined;
  const s = rec(top.syLatch, "params.syLatch");
  only(s, "params.syLatch", ["revision", "enabled", "cheapAction", "strongAction", "confirmations", "requireNewEvidence", "sameCategory", "maxJudgeCallsPerCell", "judge", "digest"]);
  if (s.revision !== SY_LATCH_REVISION) throw new TypeError(`params.syLatch.revision must be ${SY_LATCH_REVISION}`);
  if (typeof s.enabled !== "boolean") throw new TypeError("params.syLatch.enabled must be a boolean");
  const cheapAction = action(s.cheapAction, "params.syLatch.cheapAction");
  const strongAction = action(s.strongAction, "params.syLatch.strongAction");
  if (!sameExactAction(cheapAction, policy.cheapAction)) throw new TypeError("params.syLatch.cheapAction must equal policy.cheapAction");
  if (!sameExactAction(strongAction, policy.frontierAction)) throw new TypeError("params.syLatch.strongAction must equal policy.frontierAction");
  const confirmations = posInt(s.confirmations, "params.syLatch.confirmations");
  if (typeof s.requireNewEvidence !== "boolean" || typeof s.sameCategory !== "boolean") {
    throw new TypeError("params.syLatch.requireNewEvidence/sameCategory must be booleans");
  }
  const maxJudgeCallsPerCell = posInt(s.maxJudgeCallsPerCell, "params.syLatch.maxJudgeCallsPerCell");
  const j = rec(s.judge, "params.syLatch.judge");
  only(j, "params.syLatch.judge", ["action", "maxOutputTokens", "deadlineMs", "instructionRevision", "window"]);
  const judgeAction = action(j.action, "params.syLatch.judge.action");
  if (!policy.legalActions.some((a) => sameExactAction(a, judgeAction))) throw new TypeError("params.syLatch.judge.action must be one of policy.legalActions");
  const maxOutputTokens = posInt(j.maxOutputTokens, "params.syLatch.judge.maxOutputTokens");
  if (maxOutputTokens > WRITE_JUDGE_MAX_OUTPUT_TOKENS) throw new TypeError(`params.syLatch.judge.maxOutputTokens must be <= ${WRITE_JUDGE_MAX_OUTPUT_TOKENS}`);
  const deadlineMs = posInt(j.deadlineMs, "params.syLatch.judge.deadlineMs");
  if (deadlineMs > WRITE_JUDGE_MAX_DEADLINE_MS) throw new TypeError(`params.syLatch.judge.deadlineMs must be <= ${WRITE_JUDGE_MAX_DEADLINE_MS}`);
  if (j.instructionRevision !== SY_LATCH_INSTRUCTION_REVISION) throw new TypeError(`params.syLatch.judge.instructionRevision must be ${SY_LATCH_INSTRUCTION_REVISION}`);
  const w = rec(j.window, "params.syLatch.judge.window");
  only(w, "params.syLatch.judge.window", ["systemChars", "firstUserChars", "recentMessages", "messageChars", "totalChars"]);
  const window = Object.freeze({
    systemChars: posInt(w.systemChars, "params.syLatch.judge.window.systemChars"),
    firstUserChars: posInt(w.firstUserChars, "params.syLatch.judge.window.firstUserChars"),
    recentMessages: posInt(w.recentMessages, "params.syLatch.judge.window.recentMessages"),
    messageChars: posInt(w.messageChars, "params.syLatch.judge.window.messageChars"),
    totalChars: posInt(w.totalChars, "params.syLatch.judge.window.totalChars"),
  });
  try {
    writeJudgeStreamOptions(judgeAction, maxOutputTokens);
  } catch (error) {
    throw new TypeError(`params.syLatch.judge.action: ${(error as Error).message}`);
  }
  const { digest, ...rest } = s;
  const computed = syLatchDigest(rest);
  if (digest !== computed) throw new TypeError(`params.syLatch digest mismatch: file declares ${String(digest)}, content digests to ${computed}`);
  return Object.freeze({
    params: Object.freeze({
      revision: SY_LATCH_REVISION, enabled: s.enabled, cheapAction, strongAction, confirmations,
      requireNewEvidence: s.requireNewEvidence, sameCategory: s.sameCategory, maxJudgeCallsPerCell,
      judge: Object.freeze({ action: judgeAction, maxOutputTokens, deadlineMs, instructionRevision: SY_LATCH_INSTRUCTION_REVISION, window }),
    }),
    digest: computed,
  });
}

// ---------------------------------------------------------------------------
// Latch state machine (escalation.rs:340-430, patched router)
// ---------------------------------------------------------------------------

export interface SyLatchVerdict {
  readonly escalate: boolean;
  readonly category: SyLatchCategory;
  readonly newEvidence: boolean;
  readonly reason: string;
}

export interface SyLatchState {
  readonly streak: number;
  readonly category: SyLatchCategory | null;
  readonly latched: boolean;
  readonly judgeCalls: number;
}

export const INITIAL_SY_LATCH_STATE: SyLatchState = Object.freeze({ streak: 0, category: null, latched: false, judgeCalls: 0 });

export type SyLatchStepReason = "vote" | "vote_restart" | "decline" | "stale_evidence" | "judge_unavailable" | "latched";

/**
 * One judge outcome. `null` = judge unavailable/malformed: the streak is preserved (Switchyard
 * `None => (false, held, held_category)`). A qualifying vote is `escalate && category != none`
 * (and `new_evidence` when required); same category increments, a different one restarts at 1.
 * Anything else resets to 0. `latched` becomes true once streak ≥ confirmations, and stays.
 */
export function stepSyLatch(state: SyLatchState, verdict: SyLatchVerdict | null, params: Pick<SyLatchParams, "confirmations" | "requireNewEvidence" | "sameCategory">): { readonly state: SyLatchState; readonly reason: SyLatchStepReason } {
  if (state.latched) return { state, reason: "latched" };
  if (verdict === null) return { state, reason: "judge_unavailable" };
  const vote = verdict.escalate && verdict.category !== "none";
  if (!vote) return { state: Object.freeze({ ...state, streak: 0, category: null }), reason: "decline" };
  if (params.requireNewEvidence && !verdict.newEvidence) return { state: Object.freeze({ ...state, streak: 0, category: null }), reason: "stale_evidence" };
  const continues = !params.sameCategory || state.category === null || state.category === verdict.category;
  const streak = continues ? state.streak + 1 : 1;
  const latched = streak >= params.confirmations;
  return {
    state: Object.freeze({ ...state, streak, category: verdict.category, latched }),
    reason: latched ? "latched" : continues ? "vote" : "vote_restart",
  };
}

// ---------------------------------------------------------------------------
// Instruction (Switchyard prompts/escalation/prompt.md, Apache-2.0, adapted for τ² customer service)
// ---------------------------------------------------------------------------

export const SY_LATCH_INSTRUCTION = [
  "You are an escalation judge inside an agent router. (Adapted from NVIDIA NeMo Switchyard's escalation prompt, Apache-2.0.)",
  "The session started on the EFFICIENT tier (a cheap but capable model). Your job is to detect when the run is genuinely in",
  "trouble so the router can escalate the rest of the task to the STRONG tier (frontier, expensive). The agent is a customer-service",
  "agent: it talks to a customer, follows a written domain policy, reads records with lookup tools and changes them with write tools.",
  "",
  "You see a condensed view of one session: the task framing (system prompt + first user message) and the most recent turns of",
  "activity (assistant messages, tool calls, tool results, customer messages). Judge the *trajectory* — is the agent making real",
  "progress toward resolving the customer's request correctly under the policy — not the difficulty of the task itself.",
  "Return exactly one JSON object:",
  "",
  "{\"escalate\": boolean, \"category\": \"none|repetition|false_progress|drift|desperation|capability_gap\", \"new_evidence\": boolean, \"reason\": \"one short sentence naming the pattern\"}",
  "",
  "Use `category: \"none\"` whenever `escalate` is false. `new_evidence` is true only when the NEWEST assistant turn or its resulting",
  "tool output adds evidence for the named pattern. Older turns may establish context, but do not repeat an escalation vote solely",
  "because old trouble remains visible in the rolling transcript. If the newest turn recovered, adapted, or made progress, return",
  "`escalate: false`, `category: \"none\"`, and `new_evidence: false`.",
  "",
  "Escalation is one-way for the rest of the task and expensive. Escalate only on a clear PATTERN of trouble, never on a single failed",
  "tool call. When the evidence is thin or ambiguous, decline with `category: \"none\"` and `new_evidence: false`.",
  "",
  "The bar is not \"is there friction\" — customer service is full of friction the efficient tier works through on its own. The bar is",
  "\"is this run likely DOOMED without intervention\": the agent is stuck or heading to a wrong irreversible change, and its recent",
  "behavior shows no mechanism by which the next few turns would look different.",
  "",
  "# Is the stuck point beyond the efficient tier?",
  "Escalate sooner — a stronger model would likely break the loop: reconciling several records and policy rules at once (which items,",
  "which order, which payment method, what the policy allows); multi-step arithmetic over prices, refunds or dates the agent keeps",
  "getting almost-right; a request whose correct resolution hinges on a policy clause none of the attempts have applied.",
  "Hold weak — the efficient tier resolves these: authenticating the customer, routine lookups, asking for a missing id, a single",
  "rejected call that the next turn corrects. Hold weak — no model can fix these: the customer refuses to provide required",
  "information, the requested item or record does not exist, or the policy plainly forbids the request and the agent says so.",
  "",
  "# Trouble patterns — escalate when you see these",
  "Repetition and loops: the same tool call failing across 2+ DISTINCT assistant turns with materially the same error; the same",
  "record looked up again and again without new information; asking the customer the same question they already answered.",
  "False progress: telling the customer an action succeeded while the latest tool result shows an error or was never run; the",
  "agent's stated reading of a tool result contradicts what the result says (wrong price, wrong item, wrong status); proposing or",
  "confirming a change whose arguments do not match what the customer asked for or what the lookups returned.",
  "Drift and dead ends: activity no longer serves the customer's stated request; violating an explicit policy constraint (acting",
  "without the customer's explicit confirmation, changing a record the policy says cannot change, transferring when the policy says",
  "to resolve); acting on guessed ids or values never seen in a tool result; contradicting something already established earlier.",
  "Desperation: giving up, transferring to a human without a policy reason, or apologising in circles instead of acting.",
  "",
  "# Expected friction — do NOT escalate on these",
  "A lookup that returns 'not found' once while the agent is still identifying the customer or the order; asking the customer to",
  "confirm before a write (that is policy); a tool error fixed or meaningfully acted on in the immediately following turn; trying a",
  "DIFFERENT lookup after one fails; the agent waiting for the customer's answer; reading several orders or products to find the",
  "right one. The distinguishing question: across DISTINCT assistant turns, is each failure producing new information that changes",
  "the next action? Failing forward is fine; failing in place is trouble. If this session already shows friction the agent cleared",
  "(an error followed by a correct retry), lean toward holding.",
  "",
  "# Worked examples (none drawn from any benchmark task set)",
  "* Turn 2; the agent found the customer by email and is now reading their first order. -> {\"escalate\": false, \"category\": \"none\", \"new_evidence\": false, \"reason\": \"orienting on the customer's records\"}",
  "* The agent has called modify_order three times with the same item id and received the same 'item not available' error. -> {\"escalate\": true, \"category\": \"repetition\", \"new_evidence\": true, \"reason\": \"same rejected write retried without change\"}",
  "* The agent tells the customer 'your refund is processed' but the last tool result is an error. -> {\"escalate\": true, \"category\": \"false_progress\", \"new_evidence\": true, \"reason\": \"claims success contradicted by the latest tool result\"}",
  "* The customer asked to exchange a blue shirt for the red one; the agent's proposed exchange uses an item id the product lookup lists as a green variant. -> {\"escalate\": true, \"category\": \"false_progress\", \"new_evidence\": true, \"reason\": \"proposed item contradicts the customer's request and the lookup\"}",
  "* One lookup failed on a typo; the next turn retried with the corrected id and succeeded. -> {\"escalate\": false, \"category\": \"none\", \"new_evidence\": false, \"reason\": \"latest turn recovered\"}",
  "* The agent asked the customer for the order id for the third time after it was given twice. -> {\"escalate\": true, \"category\": \"repetition\", \"new_evidence\": true, \"reason\": \"re-asking for information already provided\"}",
  "",
  "Do not emit markdown, commentary, or chain-of-thought — only the JSON object.",
].join("\n");

// ---------------------------------------------------------------------------
// Condensed window (util/escalation.rs:473-565)
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clip(text: string, chars: number): string {
  return text.length <= chars ? text : `${text.slice(0, Math.max(0, chars - 1))}…`;
}

function renderBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const c of content) {
    if (!isRecord(c)) continue;
    if (c.type === "text" && typeof c.text === "string") parts.push(c.text);
    else if (c.type === "toolCall" && typeof c.name === "string") parts.push(`[call ${c.name} ${JSON.stringify(c.arguments ?? {})}]`);
    // thinking/redacted blocks are never shown to the judge.
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

/** One line per message; customer = τ² user turn, `tool <name>` = a tool result. */
export function renderMessage(message: unknown, chars: number): string | null {
  if (!isRecord(message)) return null;
  const body = renderBlocks(message.content);
  switch (message.role) {
    case "user": return `CUSTOMER: ${clip(body, chars)}`;
    case "assistant": return body === "" ? null : `AGENT: ${clip(body, chars)}`;
    case "toolResult": {
      const name = typeof message.toolName === "string" ? message.toolName : "unknown";
      return `TOOL ${name}${message.isError === true ? " (error)" : ""}: ${clip(body, chars)}`;
    }
    default: return null;
  }
}

export interface SyLatchJudgeView {
  readonly text: string;
  readonly recentIncluded: number;
  readonly recentDropped: number;
  readonly chars: number;
}

/** Switchyard's condensed view: system prompt, first user message, then the newest messages that fit. */
export function condensedView(messages: readonly unknown[], systemPrompt: string | undefined, window: SyLatchWindow): SyLatchJudgeView {
  const firstUserIdx = messages.findIndex((m) => isRecord(m) && m.role === "user");
  const head = [
    `SYSTEM PROMPT (truncated):\n${clip((systemPrompt ?? "").trim(), window.systemChars) || "(unavailable)"}`,
    `FIRST USER MESSAGE:\n${firstUserIdx < 0 ? "(none)" : clip(renderBlocks((messages[firstUserIdx] as Record<string, unknown>).content), window.firstUserChars)}`,
  ].join("\n\n");
  const rest = messages.filter((_, i) => i !== firstUserIdx);
  const recentRaw = rest.slice(-window.recentMessages).map((m) => renderMessage(m, window.messageChars)).filter((l): l is string => l !== null);
  const budget = window.totalChars - head.length - 40;
  const kept: string[] = [];
  let used = 0;
  for (let i = recentRaw.length - 1; i >= 0; i--) {
    const line = recentRaw[i]!;
    if (used + line.length + 1 > budget) break;
    kept.unshift(line);
    used += line.length + 1;
  }
  const text = `${head}\n\nRECENT ACTIVITY (oldest first):\n${kept.join("\n")}`;
  return Object.freeze({ text, recentIncluded: kept.length, recentDropped: recentRaw.length - kept.length, chars: text.length });
}

// ---------------------------------------------------------------------------
// Verdict parse (schema.json; anything else is unavailable, never a decline)
// ---------------------------------------------------------------------------

export type SyLatchParse = { readonly ok: true; readonly verdict: SyLatchVerdict } | { readonly ok: false; readonly failure: string };

export function parseSyLatchVerdict(text: string): SyLatchParse {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return { ok: false, failure: "no JSON object" };
  let value: unknown;
  try { value = JSON.parse(text.slice(start, end + 1)); } catch { return { ok: false, failure: "invalid JSON" }; }
  if (!isRecord(value)) return { ok: false, failure: "not an object" };
  const { escalate, category, new_evidence: newEvidence, reason } = value;
  if (typeof escalate !== "boolean" || typeof newEvidence !== "boolean" || typeof reason !== "string") return { ok: false, failure: "missing or mistyped field" };
  if (!(SY_LATCH_CATEGORIES as readonly unknown[]).includes(category)) return { ok: false, failure: "unknown category" };
  return { ok: true, verdict: Object.freeze({ escalate, category: category as SyLatchCategory, newEvidence, reason }) };
}

// ---------------------------------------------------------------------------
// Request + invocation (write-judge transport)
// ---------------------------------------------------------------------------

export interface SyLatchJudgeRequest {
  readonly context: { readonly systemPrompt: string; readonly messages: readonly unknown[] };
  readonly options: WriteJudgeStreamOptions;
  readonly promptDigest: Digest;
  readonly view: SyLatchJudgeView;
}

export function buildSyLatchJudgeRequest(messages: readonly unknown[], systemPrompt: string | undefined, judge: SyLatchJudgeParams, now: () => number = Date.now): SyLatchJudgeRequest {
  const view = condensedView(messages, systemPrompt, judge.window);
  const options = writeJudgeStreamOptions(judge.action, judge.maxOutputTokens);
  const content = [{ type: "text", text: view.text }];
  const context = Object.freeze({ systemPrompt: SY_LATCH_INSTRUCTION, messages: Object.freeze([{ role: "user", content, timestamp: now() }]) });
  return Object.freeze({
    context, options, view,
    promptDigest: digestOf({ context: { systemPrompt: SY_LATCH_INSTRUCTION, messages: [{ role: "user", content }] }, options }),
  });
}

export const SY_LATCH_REASON_CODES = ["judge_ok", "malformed", "tool_call", "timeout", "provider_error", "aborted", "model_unavailable", "auth_failed", "config_mismatch"] as const;
export type SyLatchReasonCode = (typeof SY_LATCH_REASON_CODES)[number];

export interface SyLatchJudgeReceipt {
  readonly schema: typeof SY_LATCH_JUDGE_SCHEMA;
  readonly mechanismId: "sy_latch_judge";
  readonly accountingRole: "writeJudge";
  readonly instructionRevision: typeof SY_LATCH_INSTRUCTION_REVISION;
  readonly paramsDigest: Digest;
  readonly promptDigest: Digest | null;
  readonly viewChars: number | null;
  readonly recentIncluded: number | null;
  readonly requestMaxTokens: number | null;
  readonly thinkingBudgetTokens: number | null;
  readonly deadlineMs: number;
  readonly proposedAction: ExactAction;
  readonly appliedAction: Evidence<ExactAction>;
  readonly servedAction: Evidence<ExactAction>;
  readonly attributedAction: { readonly providerId: string; readonly modelId: string } | null;
  readonly called: boolean;
  /** Parsed verdict; null = unavailable (streak preserved). */
  readonly verdict: SyLatchVerdict | null;
  readonly reasonCode: SyLatchReasonCode;
  readonly rawText: string | null;
  readonly stopReason: string | null;
  readonly latencyMs: number;
  readonly usage: Evidence<WriteJudgeUsage>;
  readonly costUsd: Evidence<number>;
  readonly failure: string | null;
}

export interface RunSyLatchJudgeInput {
  readonly registry: WriteJudgeModelRegistry;
  readonly messages: readonly unknown[];
  readonly systemPrompt?: string;
  readonly judge: SyLatchJudgeParams;
  readonly rateCard?: Tau2CatalogueRateCard;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly onLateUsage?: (late: WriteJudgeLateUsage) => void;
}

function usageFrom(value: unknown): WriteJudgeUsage {
  const u = isRecord(value) ? value : {};
  const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : null);
  return Object.freeze({ input: num(u.input), output: num(u.output), cacheRead: num(u.cacheRead), cacheWrite: num(u.cacheWrite), totalTokens: num(u.totalTokens) });
}

class DeadlineError extends Error {}

/** Runs the judge once. Never throws: every failure returns `verdict: null` (unavailable). */
export async function runSyLatchJudge(input: RunSyLatchJudgeInput): Promise<SyLatchJudgeReceipt> {
  const judge = input.judge;
  const now = input.now ?? Date.now;
  const started = now();
  const base = {
    schema: SY_LATCH_JUDGE_SCHEMA, mechanismId: "sy_latch_judge" as const, accountingRole: "writeJudge" as const,
    instructionRevision: SY_LATCH_INSTRUCTION_REVISION, paramsDigest: digestOf(judge), deadlineMs: judge.deadlineMs,
    proposedAction: Object.freeze({ ...judge.action }),
    servedAction: unknown("provider-served identity is not exposed by registry.complete"),
  };
  const unavailable = (reasonCode: SyLatchReasonCode, failure: string, extra: Partial<SyLatchJudgeReceipt> = {}): SyLatchJudgeReceipt => Object.freeze({
    ...base, promptDigest: null, viewChars: null, recentIncluded: null, requestMaxTokens: null, thinkingBudgetTokens: null,
    appliedAction: unknown("judge not called"), attributedAction: null, called: false, verdict: null, reasonCode,
    rawText: null, stopReason: null, latencyMs: Math.max(0, now() - started), usage: unknown("judge not called"),
    costUsd: unknown("judge not called"), failure, ...extra,
  });
  let request: SyLatchJudgeRequest;
  try { request = buildSyLatchJudgeRequest(input.messages, input.systemPrompt, judge, now); } catch (error) {
    return unavailable("config_mismatch", (error as Error).message);
  }
  const promptFields = {
    promptDigest: request.promptDigest, viewChars: request.view.chars, recentIncluded: request.view.recentIncluded,
    requestMaxTokens: request.options.maxTokens, thinkingBudgetTokens: request.options.thinkingEnabled ? request.options.thinkingBudgetTokens : null,
  };
  const model = input.registry.find(judge.action.providerId, judge.action.modelId);
  if (model === undefined || model === null) return unavailable("model_unavailable", `${judge.action.providerId}/${judge.action.modelId} is not in the model registry`, promptFields);
  let auth: Awaited<ReturnType<WriteJudgeModelRegistry["getApiKeyAndHeaders"]>>;
  try { auth = await input.registry.getApiKeyAndHeaders(model as never); } catch (error) { return unavailable("auth_failed", (error as Error).message, promptFields); }
  if (!auth.ok) return unavailable("auth_failed", auth.error ?? "no credentials", promptFields);

  const controller = new AbortController();
  const signal = input.signal === undefined ? controller.signal : AbortSignal.any([input.signal, controller.signal]);
  let timedOut = false;
  const completion = Promise.resolve().then(() => input.registry.complete(model as never, request.context, {
    ...(auth.apiKey === undefined ? {} : { apiKey: auth.apiKey }),
    ...(auth.headers === undefined ? {} : { headers: auth.headers }),
    ...(auth.env === undefined ? {} : { env: auth.env }),
    ...request.options,
    signal,
  })) as Promise<{ content?: readonly { type?: string; text?: string }[]; usage?: unknown; stopReason?: string; errorMessage?: string; provider?: string; model?: string } | undefined>;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { timedOut = true; controller.abort(); reject(new DeadlineError("deadline")); }, judge.deadlineMs);
  });
  const calledFields = { ...promptFields, called: true, appliedAction: unknown("registry.complete exposes no applied read-back") };
  let response: Awaited<typeof completion>;
  try {
    response = await Promise.race([completion, deadline]);
  } catch (error) {
    if (timedOut) {
      void completion.then((r) => input.onLateUsage?.(Object.freeze({ promptDigest: request.promptDigest, usage: usageFrom(r?.usage), stopReason: r?.stopReason ?? null })), () => undefined);
      return unavailable("timeout", `no verdict within ${judge.deadlineMs} ms`, { ...calledFields, usage: unknown("judge timed out before usage settled"), costUsd: unknown("judge timed out") });
    }
    return unavailable("provider_error", (error as Error)?.message ?? String(error), { ...calledFields, usage: unknown("completion rejected"), costUsd: unknown("completion rejected") });
  } finally {
    clearTimeout(timer);
  }
  const usage = usageFrom(response?.usage);
  const settled = {
    ...calledFields, usage: known(usage, "phi:modelRegistry.complete.usage"), costUsd: writeJudgeCost(usage, judge.action, input.rateCard),
    attributedAction: typeof response?.provider === "string" && typeof response?.model === "string" ? Object.freeze({ providerId: response.provider, modelId: response.model }) : null,
    stopReason: response?.stopReason ?? null,
  };
  if (settled.stopReason === "error" || settled.stopReason === "aborted") {
    return unavailable(settled.stopReason === "error" ? "provider_error" : "aborted", response?.errorMessage ?? settled.stopReason, settled);
  }
  const content = response?.content ?? [];
  const rawText = content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
  if (content.some((c) => c.type === "toolCall")) return unavailable("tool_call", "judge answered with a tool call", { ...settled, rawText });
  const parsed = parseSyLatchVerdict(rawText);
  if (!parsed.ok) return unavailable("malformed", parsed.failure, { ...settled, rawText });
  return Object.freeze({ ...base, ...settled, rawText, verdict: parsed.verdict, reasonCode: "judge_ok" as const, latencyMs: Math.max(0, now() - started), failure: null });
}
