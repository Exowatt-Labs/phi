/**
 * Pre-commit / pre-send judge for a cheaper action's consequential step (SPEC §34.3–34.4, §34.8).
 *
 * The judge is a router role, not the task agent. It sees a frozen instruction plus either
 *   - `compact`: user messages + selected tool results + the proposal (screened in
 *     docs/research/2026-10-06-commit-advisor-feasibility.md: sonnet@low 5/6 recall, 0/16 false flags), or
 *   - `appended_prefix`: the agent's own request (systemPrompt, tools, messages — the same object
 *     references, so Phi serializes a byte-identical prefix and the provider cache can be shared) plus
 *     one appended user message carrying the instruction and the proposal
 *     (docs/research/2026-10-06-escalation-trigger-cost-replay.md T4c).
 * and answers a closed verdict. `approve` lets the proposal proceed unchanged; everything else —
 * a FLAG, malformed text, a tool call, a timeout, a provider error, a config mismatch — fails closed
 * to `escalate`. The module's API cannot return replacement arguments or text: the receipt carries
 * only digests of the proposal and a closed verdict/reason code (free text is recorded, never parsed
 * for control beyond the single VERDICT line).
 *
 * Primary mode is `decision_text` (a draft reply after a product lookup — task 60 is a presentation
 * omission, not a wrong write argument; combo-v2 failure mining §1); `write_batch` is secondary.
 * `presentationPrefilter` is the deterministic gate that keeps the judge off turns that cannot be
 * the screened failure (≥2 available variants observed AND the draft names ≤1 of them).
 *
 * Transport: `ctx.modelRegistry.complete` only (the `phi -p` CLI path bills ~14K extra input tokens).
 * Served identity stays `unknown`; cost stays `unknown` unless every usage bucket and a rate are known.
 */
import type { Digest, Evidence, ExactAction } from "../contracts/core.ts";
import { known, unknown } from "../contracts/core.ts";
import { digestOf } from "../contracts/digest.ts";
import { selectTau2Rate, tau2BucketCostUsd, type Tau2CatalogueRateCard } from "../eval/tau2/rate-card.ts";

export class WriteJudgeConfigError extends Error {}

export const WRITE_JUDGE_SCHEMA = "phi-router.write-judge.v1" as const;
export const WRITE_JUDGE_INSTRUCTION_REVISION = "advisor-screen-2026-10-06.v1" as const;
/** §34.3 invocation bounds (15 s deadline as in the cascade judge; ≤ 100 visible output tokens per T49 / T4c). */
export const WRITE_JUDGE_MAX_DEADLINE_MS = 15_000;
export const WRITE_JUDGE_MAX_OUTPUT_TOKENS = 100;

/**
 * Effort → thinking encoding the agent's own turn gets in Phi 0.83.0-exo.38. `modelRegistry.complete` dispatches to the
 * anthropic-messages `stream`, which ignores `reasoningEffort`; the agent loop goes through `streamSimple`, which, for a
 * model without `compat.forceAdaptiveThinking` (the exowatt fable/opus/sonnet aliases as provider-composer rewrites them
 * from models.json), sends `thinking: {type: "enabled", budget_tokens}` from these default budgets
 * (`adjustMaxTokensForThinking`; no `thinkingBudgets` override in settings), and `thinking: {type: "disabled"}` for off.
 * Anything not in this table (other providers/models, xhigh/max) has no verified mapping and fails closed.
 */
export const WRITE_JUDGE_THINKING_BUDGETS = Object.freeze({ minimal: 1024, low: 2048, medium: 8192, high: 16384 } as const);
const BUDGET_THINKING_ACTIONS = new Set(["exowatt/fable", "exowatt/opus", "exowatt/sonnet"]);

export type WriteJudgeStreamOptions =
  | { readonly maxTokens: number; readonly thinkingEnabled: false }
  | { readonly maxTokens: number; readonly thinkingEnabled: true; readonly thinkingBudgetTokens: number };

/**
 * Stream options for the judge's action. Cap rule (Anthropic budget thinking: budget_tokens ≥ 1024 and
 * max_tokens > budget_tokens): max_tokens = thinking budget + the visible verdict cap, the smallest cap that keeps the
 * agent's exact budget (thinking settings are part of the cache key) and still leaves room for the VERDICT line.
 */
export function writeJudgeStreamOptions(action: ExactAction, visibleOutputTokens: number): WriteJudgeStreamOptions {
  if (!BUDGET_THINKING_ACTIONS.has(`${action.providerId}/${action.modelId}`)) {
    throw new WriteJudgeConfigError(`no verified thinking encoding for ${action.providerId}/${action.modelId}`);
  }
  if (action.effort === "off") return Object.freeze({ maxTokens: visibleOutputTokens, thinkingEnabled: false as const });
  const budget = (WRITE_JUDGE_THINKING_BUDGETS as Record<string, number>)[action.effort];
  if (budget === undefined) throw new WriteJudgeConfigError(`no verified thinking encoding for effort ${action.effort}`);
  return Object.freeze({ maxTokens: budget + visibleOutputTokens, thinkingEnabled: true as const, thinkingBudgetTokens: budget });
}

export type WriteJudgeVerdict = "approve" | "escalate";
export const WRITE_JUDGE_REASON_CODES = [
  "judge_ok", "judge_flag", "malformed", "tool_call", "timeout", "provider_error", "aborted",
  "model_unavailable", "auth_failed", "config_mismatch",
] as const;
export type WriteJudgeReasonCode = (typeof WRITE_JUDGE_REASON_CODES)[number];

// ---------------------------------------------------------------------------
// Proposal (read-only by type and frozen at runtime)
// ---------------------------------------------------------------------------

export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };
export interface ProposedWriteCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: { readonly [key: string]: JsonValue };
}
export type WriteJudgeProposal =
  | { readonly kind: "decision_text"; readonly text: string }
  | { readonly kind: "write_batch"; readonly calls: readonly ProposedWriteCall[] };

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

/** Deep-copies and freezes the proposal; the judge never holds a mutable view of the agent's arguments. */
export function freezeProposal(proposal: WriteJudgeProposal): WriteJudgeProposal {
  return deepFreeze(JSON.parse(JSON.stringify(proposal)) as WriteJudgeProposal);
}

// ---------------------------------------------------------------------------
// Params
// ---------------------------------------------------------------------------

export type WriteJudgePromptShape = "compact" | "appended_prefix";

export interface WriteJudgeParams {
  readonly action: ExactAction;
  readonly promptShape: WriteJudgePromptShape;
  readonly maxOutputTokens: number;
  readonly deadlineMs: number;
  readonly instructionRevision: typeof WRITE_JUDGE_INSTRUCTION_REVISION;
  /** compact only: tool results included in the prompt (τ² retail adapter default). */
  readonly toolResultNames: readonly string[];
  /** compact only: keep only `available: true` variants of product-detail results (cost lever b). */
  readonly pruneUnavailableVariants: boolean;
  /** compact + decision_text only: include order-detail results (dropping them is cost lever b). */
  readonly decisionIncludesOrderResults: boolean;
}

export const DEFAULT_WRITE_JUDGE_PARAMS: WriteJudgeParams = Object.freeze({
  action: Object.freeze({ providerId: "exowatt", modelId: "sonnet", effort: "low" as const }),
  promptShape: "compact" as const,
  maxOutputTokens: WRITE_JUDGE_MAX_OUTPUT_TOKENS,
  deadlineMs: WRITE_JUDGE_MAX_DEADLINE_MS,
  instructionRevision: WRITE_JUDGE_INSTRUCTION_REVISION,
  toolResultNames: Object.freeze(["get_order_details", "get_product_details"]),
  pruneUnavailableVariants: true,
  decisionIncludesOrderResults: false,
});

export function validateWriteJudgeParams(params: WriteJudgeParams): void {
  if (!Number.isInteger(params.maxOutputTokens) || params.maxOutputTokens < 1 || params.maxOutputTokens > WRITE_JUDGE_MAX_OUTPUT_TOKENS) {
    throw new RangeError(`write judge maxOutputTokens must be an integer in 1..${WRITE_JUDGE_MAX_OUTPUT_TOKENS}`);
  }
  if (!Number.isInteger(params.deadlineMs) || params.deadlineMs < 1 || params.deadlineMs > WRITE_JUDGE_MAX_DEADLINE_MS) {
    throw new RangeError(`write judge deadlineMs must be an integer in 1..${WRITE_JUDGE_MAX_DEADLINE_MS}`);
  }
  if (params.instructionRevision !== WRITE_JUDGE_INSTRUCTION_REVISION) throw new RangeError(`unknown instruction revision ${String(params.instructionRevision)}`);
  if (params.promptShape !== "compact" && params.promptShape !== "appended_prefix") throw new RangeError(`unknown promptShape ${String(params.promptShape)}`);
}

// ---------------------------------------------------------------------------
// Frozen instructions (verbatim from the feasibility screen, /tmp/advisor/{build,w101}.py)
// ---------------------------------------------------------------------------

export const DECISION_TEXT_INSTRUCTION =
  "You are a pre-send reviewer for a retail customer-service agent. You see the customer's messages, the order and "
  + "product-catalog lookups the agent made, and the agent's DRAFT reply. Decide whether the draft unilaterally narrows the "
  + "customer's choice: i.e. the tool results contain two or more available variants that satisfy everything the customer has "
  + "actually stated (attributes, price limits), but the draft presents only one of them, or recommends one without listing "
  + "the other eligible alternatives. Do not penalize a single option when the customer's stated constraints determine it "
  + "uniquely, when the draft lists all eligible options, or when the draft is not presenting product options at all.\n"
  + "Answer with exactly one line 'VERDICT: OK' or 'VERDICT: FLAG', then one line 'REASON: <=40 words' naming any omitted item ids.";

export const WRITE_BATCH_INSTRUCTION =
  "You verify a retail customer-service agent's proposed write before it executes. Given the customer's messages, the "
  + "order/product lookups, the agent's last message, and the proposed tool call, check that every new item id is the exact "
  + "variant the customer confirmed (attributes and price), and that the call matches the customer's request. "
  + "Answer 'VERDICT: OK' or 'VERDICT: FLAG' on one line, then 'REASON: <=40 words'.";

/** Prepended to the appended question in `appended_prefix` (the agent's system prompt cannot change). */
export const APPENDED_PREFIX_PREAMBLE =
  "[Router pre-commit check: this message is not from the customer. Do not call any tool and do not continue the conversation; answer only as instructed.]";

// ---------------------------------------------------------------------------
// Phi message projection (structural subset of Phi 0.83 `Message`)
// ---------------------------------------------------------------------------

/** The agent's provider request as Phi built it (Context: systemPrompt, messages, tools) plus its action. */
export interface AgentRequestSnapshot {
  readonly action: ExactAction;
  readonly systemPrompt?: string;
  readonly messages: readonly unknown[];
  readonly tools?: readonly unknown[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((c) => isRecord(c) && c.type === "text" && typeof c.text === "string").map((c) => (c as { text: string }).text).join("\n");
}

function pruneProductDetails(text: string): string {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return text; }
  if (!isRecord(value) || !isRecord(value.variants)) return text;
  const variants: Record<string, unknown> = {};
  for (const [id, v] of Object.entries(value.variants)) if (isRecord(v) && v.available === true) variants[id] = v;
  return JSON.stringify({ ...value, variants });
}

/** Compact transcript sections (`### USER`, `### TOOL name(args)`), in transcript order. */
export function compactSections(messages: readonly unknown[], params: WriteJudgeParams, proposalKind: WriteJudgeProposal["kind"]): { sections: string[]; lastAssistantText: string | null } {
  const callArgs = new Map<string, unknown>();
  const sections: string[] = [];
  let lastAssistantText: string | null = null;
  const included = new Set(params.toolResultNames.filter((n) => proposalKind === "write_batch" || params.decisionIncludesOrderResults || n !== "get_order_details"));
  for (const m of messages) {
    if (!isRecord(m)) continue;
    if (m.role === "user") {
      const text = textOf(m.content);
      if (text !== "") sections.push(`### USER\n${text}`);
    } else if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const c of m.content) if (isRecord(c) && c.type === "toolCall" && typeof c.id === "string") callArgs.set(c.id, c.arguments);
      const text = textOf(m.content);
      if (text !== "") lastAssistantText = text;
    } else if (m.role === "toolResult" && typeof m.toolName === "string" && included.has(m.toolName)) {
      let text = textOf(m.content);
      if (params.pruneUnavailableVariants && m.toolName === "get_product_details") text = pruneProductDetails(text);
      const args = typeof m.toolCallId === "string" ? callArgs.get(m.toolCallId) : undefined;
      sections.push(`### TOOL ${m.toolName}(${JSON.stringify(args ?? {})})\n${text}`);
    }
  }
  return { sections, lastAssistantText };
}

function proposalSections(proposal: WriteJudgeProposal, lastAssistantText: string | null): string[] {
  if (proposal.kind === "decision_text") return [`### AGENT DRAFT REPLY\n${proposal.text}`];
  return [
    `### AGENT LAST MESSAGE TO CUSTOMER\n${lastAssistantText ?? ""}`,
    ...proposal.calls.map((c) => `### PROPOSED WRITE\n${JSON.stringify({ name: c.name, arguments: c.arguments })}`),
  ];
}

// ---------------------------------------------------------------------------
// Request construction
// ---------------------------------------------------------------------------

export interface WriteJudgeRequest {
  /** Phi `Context` passed to `modelRegistry.complete`. */
  readonly context: { readonly systemPrompt?: string; readonly messages: readonly unknown[]; readonly tools?: readonly unknown[] };
  /** Stream options (besides auth/signal): output cap and the agent's thinking encoding for the judge action. */
  readonly options: WriteJudgeStreamOptions;
  readonly promptShape: WriteJudgePromptShape;
  /** Digest of the whole judge request (context + options). */
  readonly promptDigest: Digest;
  /** appended_prefix: digest of the agent's (systemPrompt, tools, messages) the judge shares; null for compact. */
  readonly sharedPrefixDigest: Digest | null;
  /** Number of leading messages shared verbatim with the agent request (0 for compact). */
  readonly sharedPrefixMessages: number;
}


function sameAction(a: ExactAction, b: ExactAction): boolean {
  return a.providerId === b.providerId && a.modelId === b.modelId && a.effort === b.effort;
}

export function buildWriteJudgeRequest(agent: AgentRequestSnapshot, proposal: WriteJudgeProposal, params: WriteJudgeParams, now: () => number = Date.now): WriteJudgeRequest {
  validateWriteJudgeParams(params);
  const instruction = proposal.kind === "decision_text" ? DECISION_TEXT_INSTRUCTION : WRITE_BATCH_INSTRUCTION;
  const options = writeJudgeStreamOptions(params.action, params.maxOutputTokens);
  if (params.promptShape === "appended_prefix") {
    // A cache is keyed by model and thinking settings; a different judge action cannot share the agent's prefix.
    if (!sameAction(params.action, agent.action)) {
      throw new WriteJudgeConfigError(`appended_prefix judge action ${JSON.stringify(params.action)} differs from agent action ${JSON.stringify(agent.action)}`);
    }
    const { lastAssistantText } = proposal.kind === "write_batch" ? compactSections(agent.messages, params, proposal.kind) : { lastAssistantText: null };
    const question = [APPENDED_PREFIX_PREAMBLE, instruction, ...proposalSections(proposal, lastAssistantText)].join("\n\n");
    const appended = { role: "user", content: [{ type: "text", text: question }], timestamp: now() };
    // Same references, appended only: the agent's messages are never copied or edited.
    const context = Object.freeze({
      ...(agent.systemPrompt === undefined ? {} : { systemPrompt: agent.systemPrompt }),
      messages: Object.freeze([...agent.messages, appended]),
      ...(agent.tools === undefined ? {} : { tools: agent.tools }),
    });
    return Object.freeze({
      context, options, promptShape: "appended_prefix" as const,
      promptDigest: digestOf({ context: { ...context, messages: [...agent.messages, { role: "user", content: appended.content }] }, options }),
      sharedPrefixDigest: digestOf({ systemPrompt: agent.systemPrompt ?? null, tools: agent.tools ?? null, messages: agent.messages }),
      sharedPrefixMessages: agent.messages.length,
    });
  }
  const { sections, lastAssistantText } = compactSections(agent.messages, params, proposal.kind);
  const text = [...sections, ...proposalSections(proposal, lastAssistantText)].join("\n\n");
  const content = [{ type: "text", text }];
  const context = Object.freeze({ systemPrompt: instruction, messages: Object.freeze([{ role: "user", content, timestamp: now() }]) });
  return Object.freeze({
    context, options, promptShape: "compact" as const,
    promptDigest: digestOf({ context: { systemPrompt: instruction, messages: [{ role: "user", content }] }, options }),
    sharedPrefixDigest: null,
    sharedPrefixMessages: 0,
  });
}

// ---------------------------------------------------------------------------
// Verdict parse (closed)
// ---------------------------------------------------------------------------

export interface ParsedWriteJudgeVerdict {
  readonly verdict: WriteJudgeVerdict;
  readonly reasonCode: WriteJudgeReasonCode;
  readonly parseStatus: "ok" | "malformed";
}

/** Exactly one `VERDICT: OK|FLAG` line → approve|escalate; anything else fails closed. */
export function parseWriteJudgeVerdict(text: string): ParsedWriteJudgeVerdict {
  const verdicts = text.split(/\r?\n/).map((l) => l.trim().replace(/^\*+|\*+$/g, "").trim()).filter((l) => /^verdict\s*:/i.test(l));
  if (verdicts.length === 1) {
    const m = /^verdict\s*:\s*(ok|flag)\s*\.?$/i.exec(verdicts[0]!);
    if (m !== null) {
      return m[1]!.toLowerCase() === "ok"
        ? Object.freeze({ verdict: "approve" as const, reasonCode: "judge_ok" as const, parseStatus: "ok" as const })
        : Object.freeze({ verdict: "escalate" as const, reasonCode: "judge_flag" as const, parseStatus: "ok" as const });
    }
  }
  return Object.freeze({ verdict: "escalate" as const, reasonCode: "malformed" as const, parseStatus: "malformed" as const });
}

// ---------------------------------------------------------------------------
// Presentation pre-filter (deterministic, τ² retail adapter)
// ---------------------------------------------------------------------------

export interface PresentationPrefilterResult {
  readonly fired: boolean;
  readonly ruleId: "presentation_narrowing_candidate";
  readonly ruleVersion: 1;
  /** Available variant item ids of the most recent product-detail result. */
  readonly availableItemIds: readonly string[];
  /** Those ids the draft mentions. */
  readonly mentionedItemIds: readonly string[];
}

/**
 * Fires when the latest `get_product_details` result lists ≥ 2 available variants and the draft names
 * ≤ 1 of their item ids. Reads only what the agent has seen (§34.1); never task ids or grader data.
 */
export function presentationPrefilter(messages: readonly unknown[], draftText: string): PresentationPrefilterResult {
  let available: string[] = [];
  for (const m of messages) {
    if (!isRecord(m) || m.role !== "toolResult" || m.toolName !== "get_product_details") continue;
    try {
      const value = JSON.parse(textOf(m.content)) as unknown;
      if (isRecord(value) && isRecord(value.variants)) {
        available = Object.entries(value.variants).filter(([, v]) => isRecord(v) && v.available === true)
          .map(([id, v]) => (isRecord(v) && typeof v.item_id === "string" ? v.item_id : id)).sort();
      }
    } catch { /* non-JSON result: not a product listing */ }
  }
  const mentioned = available.filter((id) => draftText.includes(id));
  return Object.freeze({
    fired: available.length >= 2 && mentioned.length <= 1,
    ruleId: "presentation_narrowing_candidate" as const, ruleVersion: 1 as const,
    availableItemIds: Object.freeze(available), mentionedItemIds: Object.freeze(mentioned),
  });
}

// ---------------------------------------------------------------------------
// Invocation and receipt (§34.8)
// ---------------------------------------------------------------------------

/** Structural subset of Phi 0.83.0-exo.38 `ctx.modelRegistry` (same as the description-match judge runner). */
export interface WriteJudgeModelRegistry {
  find(providerId: string, modelId: string): unknown;
  getApiKeyAndHeaders(model: never): Promise<{ ok: boolean; apiKey?: string; headers?: Record<string, string>; env?: Record<string, string>; error?: string }>;
  complete(model: never, context: unknown, options: Record<string, unknown>): Promise<unknown>;
}

export interface WriteJudgeUsage {
  readonly input: number | null; readonly output: number | null; readonly cacheRead: number | null;
  readonly cacheWrite: number | null; readonly totalTokens: number | null;
}

export interface WriteJudgeLateUsage {
  readonly promptDigest: Digest;
  readonly usage: WriteJudgeUsage;
  readonly stopReason: string | null;
}

export interface WriteJudgeReceipt {
  readonly schema: typeof WRITE_JUDGE_SCHEMA;
  readonly mechanismId: "write_judge";
  readonly accountingRole: "writeJudge";
  readonly instructionRevision: typeof WRITE_JUDGE_INSTRUCTION_REVISION;
  readonly paramsDigest: Digest;
  readonly proposalKind: WriteJudgeProposal["kind"];
  readonly proposalDigest: Digest;
  /** write_batch: call ids of the batch (the gate holds them on escalate); empty for decision_text. */
  readonly proposalCallIds: readonly string[];
  readonly promptShape: WriteJudgePromptShape;
  readonly promptDigest: Digest | null;
  readonly sharedPrefixDigest: Digest | null;
  /** Visible verdict allowance (params.maxOutputTokens). */
  readonly outputTokenCap: number;
  /** max_tokens actually sent (thinking budget + visible allowance); null when no request was built. */
  readonly requestMaxTokens: number | null;
  /** budget_tokens actually sent; null for thinking off or when no request was built. */
  readonly thinkingBudgetTokens: number | null;
  readonly deadlineMs: number;
  readonly proposedAction: ExactAction;
  /** registry.complete exposes no applied read-back. */
  readonly appliedAction: Evidence<ExactAction>;
  readonly servedAction: Evidence<ExactAction>;
  /** provider/model fields reported by the response, if any (attribution only, not served identity). */
  readonly attributedAction: { readonly providerId: string; readonly modelId: string } | null;
  readonly called: boolean;
  readonly verdict: WriteJudgeVerdict;
  readonly reasonCode: WriteJudgeReasonCode;
  readonly parseStatus: "ok" | "malformed" | "not_parsed";
  /** Recorded, never parsed for control beyond the VERDICT line. */
  readonly rawText: string | null;
  readonly stopReason: string | null;
  readonly latencyMs: number;
  readonly usage: Evidence<WriteJudgeUsage>;
  readonly cacheRead: Evidence<number>;
  readonly costUsd: Evidence<number>;
  readonly failure: string | null;
}

export interface RunWriteJudgeInput {
  readonly registry: WriteJudgeModelRegistry;
  readonly agentRequest: AgentRequestSnapshot;
  readonly proposal: WriteJudgeProposal;
  readonly params?: WriteJudgeParams;
  readonly rateCard?: Tau2CatalogueRateCard;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  /** Billed usage of a completion that settled after the deadline/abort (unknown-cost lower bound, §34.3). */
  readonly onLateUsage?: (late: WriteJudgeLateUsage) => void;
}

function usageFrom(value: unknown): WriteJudgeUsage {
  const u = isRecord(value) ? value : {};
  const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : null);
  return Object.freeze({ input: num(u.input), output: num(u.output), cacheRead: num(u.cacheRead), cacheWrite: num(u.cacheWrite), totalTokens: num(u.totalTokens) });
}

export function writeJudgeCost(usage: WriteJudgeUsage, action: ExactAction, rateCard: Tau2CatalogueRateCard | undefined): Evidence<number> {
  if (rateCard === undefined) return unknown("no rate card injected");
  const actionId = `${action.providerId}/${action.modelId}`;
  if (rateCard.economics.rates[actionId] === undefined) return unknown(`rate card does not price ${actionId}`);
  if (usage.totalTokens === null) return unknown("judge usage lacks totalTokens for tier selection");
  const cost = tau2BucketCostUsd(selectTau2Rate(rateCard.economics, actionId, usage.totalTokens), usage);
  if (cost.state === "unknown") return unknown(`judge usage missing buckets: ${cost.missing.join(",")}`);
  return known(cost.usd, `rate-card:${rateCard.source.digest}:gross-nominal`);
}

class DeadlineError extends Error {}

/** Runs the judge once. Never throws for provider/parse/timeout/config failures: they return `escalate`. */
export async function runWriteJudge(input: RunWriteJudgeInput): Promise<WriteJudgeReceipt> {
  const params = input.params ?? DEFAULT_WRITE_JUDGE_PARAMS;
  validateWriteJudgeParams(params);
  const now = input.now ?? Date.now;
  const started = now();
  const proposal = freezeProposal(input.proposal);
  const base = {
    schema: WRITE_JUDGE_SCHEMA, mechanismId: "write_judge" as const, accountingRole: "writeJudge" as const,
    instructionRevision: params.instructionRevision, paramsDigest: digestOf(params),
    proposalKind: proposal.kind, proposalDigest: digestOf(proposal),
    proposalCallIds: Object.freeze(proposal.kind === "write_batch" ? proposal.calls.map((c) => c.id) : []),
    promptShape: params.promptShape, outputTokenCap: params.maxOutputTokens, deadlineMs: params.deadlineMs,
    proposedAction: Object.freeze({ ...params.action }),
    servedAction: unknown("provider-served identity is not exposed by registry.complete"),
  };
  const failClosed = (reasonCode: WriteJudgeReasonCode, failure: string, extra: Partial<WriteJudgeReceipt> = {}): WriteJudgeReceipt => Object.freeze({
    ...base, promptDigest: null, sharedPrefixDigest: null, requestMaxTokens: null, thinkingBudgetTokens: null, appliedAction: unknown("judge not called"), attributedAction: null,
    called: false, verdict: "escalate" as const, reasonCode, parseStatus: "not_parsed" as const, rawText: null, stopReason: null,
    latencyMs: Math.max(0, now() - started), usage: unknown("judge not called"), cacheRead: unknown("judge not called"),
    costUsd: unknown("judge not called"), failure, ...extra,
  });

  let request: WriteJudgeRequest;
  try { request = buildWriteJudgeRequest(input.agentRequest, proposal, params, now); } catch (error) {
    return failClosed("config_mismatch", (error as Error).message);
  }
  const promptFields = {
    promptDigest: request.promptDigest, sharedPrefixDigest: request.sharedPrefixDigest, requestMaxTokens: request.options.maxTokens,
    thinkingBudgetTokens: request.options.thinkingEnabled ? request.options.thinkingBudgetTokens : null,
  };
  const model = input.registry.find(params.action.providerId, params.action.modelId);
  if (model === undefined || model === null) return failClosed("model_unavailable", `${params.action.providerId}/${params.action.modelId} is not in the model registry`, promptFields);
  let auth: Awaited<ReturnType<WriteJudgeModelRegistry["getApiKeyAndHeaders"]>>;
  try { auth = await input.registry.getApiKeyAndHeaders(model as never); } catch (error) { return failClosed("auth_failed", (error as Error).message, promptFields); }
  if (!auth.ok) return failClosed("auth_failed", auth.error ?? "no credentials", promptFields);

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
    timer = setTimeout(() => { timedOut = true; controller.abort(); reject(new DeadlineError("deadline")); }, params.deadlineMs);
  });
  const calledFields = { ...promptFields, called: true, appliedAction: unknown("registry.complete exposes no applied read-back") };
  let response: Awaited<typeof completion>;
  try {
    response = await Promise.race([completion, deadline]);
  } catch (error) {
    if (timedOut) {
      // Billed usage that still arrives is reported for the unknown-cost lower bound.
      void completion.then((r) => input.onLateUsage?.(Object.freeze({ promptDigest: request.promptDigest, usage: usageFrom(r?.usage), stopReason: r?.stopReason ?? null })), () => undefined);
      return failClosed("timeout", `no verdict within ${params.deadlineMs} ms`, { ...calledFields, usage: unknown("judge timed out before usage settled"), cacheRead: unknown("judge timed out"), costUsd: unknown("judge timed out") });
    }
    return failClosed("provider_error", (error as Error)?.message ?? String(error), { ...calledFields, usage: unknown("completion rejected"), cacheRead: unknown("completion rejected"), costUsd: unknown("completion rejected") });
  } finally {
    clearTimeout(timer);
  }
  const usage = usageFrom(response?.usage);
  const usageEvidence = known(usage, "phi:modelRegistry.complete.usage");
  const cacheRead = usage.cacheRead === null ? unknown("cacheRead bucket not exposed") : known(usage.cacheRead, "phi:modelRegistry.complete.usage");
  const costUsd = writeJudgeCost(usage, params.action, input.rateCard);
  const attributedAction = typeof response?.provider === "string" && typeof response?.model === "string"
    ? Object.freeze({ providerId: response.provider, modelId: response.model }) : null;
  const stopReason = response?.stopReason ?? null;
  const settled = { ...calledFields, usage: usageEvidence, cacheRead, costUsd, attributedAction, stopReason };
  if (stopReason === "error" || stopReason === "aborted") {
    return failClosed(stopReason === "error" ? "provider_error" : "aborted", response?.errorMessage ?? stopReason, settled);
  }
  const content = response?.content ?? [];
  const rawText = content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
  if (content.some((c) => c.type === "toolCall")) {
    return failClosed("tool_call", "judge answered with a tool call", { ...settled, rawText, parseStatus: "malformed" });
  }
  const parsed = parseWriteJudgeVerdict(rawText);
  return Object.freeze({
    ...base, ...settled, rawText, verdict: parsed.verdict, reasonCode: parsed.reasonCode, parseStatus: parsed.parseStatus,
    latencyMs: Math.max(0, now() - started), failure: parsed.parseStatus === "ok" ? null : "malformed verdict",
  });
}
