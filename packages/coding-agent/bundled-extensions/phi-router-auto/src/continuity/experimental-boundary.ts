import type { ExactAction } from "../contracts/core.ts";

export type ToolSettlementState = "execution-settled" | "unknown";
export type BoundaryStatus =
  | { readonly kind: "disabled" | "armed" | "applied" }
  | { readonly kind: "awaiting_tools"; readonly pendingToolCallIds: readonly string[] }
  | {
      readonly kind: "ready";
      readonly proposal: ExactAction;
      readonly issuingAction: ExactAction;
      readonly issuingToolCallIds: readonly string[];
      readonly completedToolBatches: number;
    }
  | { readonly kind: "blocked"; readonly reason: string };

export interface ExperimentalBoundaryOptions {
  readonly enabled: boolean;
  /** Chosen by the benchmark/operator, never selected by this controller. */
  readonly proposal?: ExactAction;
  readonly requiredIssuingAction?: ExactAction;
  readonly completedToolBatchThreshold?: number;
}

export type ApplyExactAction = (
  proposal: ExactAction,
  issuingAction: ExactAction,
  issuingToolCallIds: readonly string[],
) => Promise<{ readonly kind: "applied" } | { readonly kind: "rejected"; readonly reason: string }>;

function sameAction(a: ExactAction, b: ExactAction): boolean {
  return a.providerId === b.providerId && a.modelId === b.modelId && a.effort === b.effort;
}

/**
 * Process-scoped experimental continuation gate. It counts completed assistant
 * tool-call batches, never individual tools, and retains ownership of every
 * observed call ID. It neither chooses an action nor interprets tool content.
 */
export class ExperimentalToolBoundary {
  readonly #enabled: boolean;
  readonly #proposal: ExactAction | undefined;
  readonly #requiredIssuingAction: ExactAction | undefined;
  readonly #threshold: number;
  #issuingAction: ExactAction | undefined;
  #declared = new Set<string>();
  #owned = new Set<string>();
  #started = new Set<string>();
  #completed = new Set<string>();
  #completedToolBatches = 0;
  #ownershipEstablished = false;
  #applying = false;
  #consumed = false;
  #blocked: string | undefined;

  constructor(options: ExperimentalBoundaryOptions) {
    this.#enabled = options.enabled;
    this.#proposal = options.proposal;
    this.#requiredIssuingAction = options.requiredIssuingAction;
    this.#threshold = options.completedToolBatchThreshold ?? 2;
    if (options.enabled && options.proposal === undefined) {
      this.#blocked = "experimental flag requires the externally chosen Sol/high action";
    } else if (!Number.isInteger(this.#threshold) || this.#threshold < 1) {
      this.#blocked = "completed tool-batch threshold must be a positive integer";
    }
  }

  get status(): BoundaryStatus {
    if (!this.#enabled) return { kind: "disabled" };
    if (this.#blocked !== undefined) return { kind: "blocked", reason: this.#blocked };
    if (this.#consumed) return { kind: "applied" };
    if (this.#issuingAction === undefined) return { kind: "armed" };
    const pending = [...this.#declared].filter((id) => !this.#completed.has(id));
    if (pending.length > 0) return { kind: "awaiting_tools", pendingToolCallIds: pending };
    if (this.#completedToolBatches < this.#threshold) return { kind: "armed" };
    return {
      kind: "ready",
      proposal: this.#proposal!,
      issuingAction: this.#issuingAction,
      issuingToolCallIds: [...this.#declared],
      completedToolBatches: this.#completedToolBatches,
    };
  }

  get completedToolBatches(): number {
    return this.#completedToolBatches;
  }

  observeAssistantMessage(toolCallIds: readonly string[], issuingAction: ExactAction): void {
    if (!this.#enabled || this.#blocked !== undefined || this.#consumed || toolCallIds.length === 0) return;
    if (this.#issuingAction !== undefined || this.#applying) {
      this.#block("a second tool-bearing assistant message arrived before all prior siblings settled");
      return;
    }
    if (this.#requiredIssuingAction !== undefined && !sameAction(issuingAction, this.#requiredIssuingAction)) {
      this.#block("issuing action did not match the frozen Luna/low initial action");
      return;
    }
    if (new Set(toolCallIds).size !== toolCallIds.length || toolCallIds.some((id) => id.length === 0)) {
      this.#block("assistant message contained invalid or duplicate tool-call IDs");
      return;
    }
    if (toolCallIds.some((id) => this.#owned.has(id))) {
      this.#block("assistant message replayed a prior tool-call ID");
      return;
    }
    this.#ownershipEstablished = true;
    this.#issuingAction = issuingAction;
    this.#declared = new Set(toolCallIds);
    this.#started = new Set();
    this.#completed = new Set();
    for (const id of toolCallIds) this.#owned.add(id);
  }

  observeToolStart(toolCallId: string): void {
    if (!this.#enabled || this.#blocked !== undefined || this.#consumed) return;
    if (this.#issuingAction === undefined || !this.#declared.has(toolCallId)) {
      this.#block("tool ownership was not established by the completed assistant message");
      return;
    }
    this.#started.add(toolCallId);
  }

  observeToolResult(toolCallId: string, settlementState: ToolSettlementState): void {
    if (!this.#enabled || this.#blocked !== undefined || this.#consumed) return;
    if (!this.#declared.has(toolCallId) || !this.#started.has(toolCallId)) {
      this.#block("tool result had unknown issuing-call ownership");
      return;
    }
    if (this.#completed.has(toolCallId)) {
      this.#block(`tool ${toolCallId} result was replayed`);
      return;
    }
    if (settlementState === "unknown") {
      this.#block(`tool ${toolCallId} has a missing, failed, mismatched, or unknown settlement receipt`);
      return;
    }
    this.#completed.add(toolCallId);
    if (this.#completed.size !== this.#declared.size) return;

    this.#completedToolBatches += 1;
    if (this.#completedToolBatches < this.#threshold) {
      this.#issuingAction = undefined;
      this.#declared = new Set();
      this.#started = new Set();
      this.#completed = new Set();
    }
  }

  blockUnknownOwnership(reason: string): void {
    if (!this.#enabled || this.#consumed) return;
    this.#block(`continuation ownership is unknown: ${reason}`);
  }

  observeUserControlChange(): void {
    if (!this.#enabled || this.#consumed || !this.#ownershipEstablished) return;
    this.#block("newer user model/thinking control superseded the experimental proposal");
  }

  /** False as soon as a causally external operator event races the transaction. */
  applicationOwnershipIsCurrent(): boolean {
    return this.#applying && this.#blocked === undefined && !this.#consumed;
  }

  async apply(applyExactAction: ApplyExactAction): Promise<BoundaryStatus> {
    const before = this.status;
    if (before.kind !== "ready") return before;
    this.#applying = true;
    let result: Awaited<ReturnType<ApplyExactAction>>;
    try {
      result = await applyExactAction(before.proposal, before.issuingAction, before.issuingToolCallIds);
    } catch {
      this.#applying = false;
      this.#block("native exact-action mutation failed with an exception");
      return { kind: "blocked", reason: this.#blocked! };
    }
    this.#applying = false;
    if (this.#blocked !== undefined) return { kind: "blocked", reason: this.#blocked };
    if (result.kind === "rejected") {
      this.#blocked = result.reason;
      return { kind: "blocked", reason: result.reason };
    }
    this.#consumed = true;
    return { kind: "applied" };
  }

  ownsToolCall(toolCallId: string): boolean {
    return this.#owned.has(toolCallId);
  }

  issuingActionMatches(action: ExactAction): boolean {
    return this.#issuingAction !== undefined && sameAction(this.#issuingAction, action);
  }

  #block(reason: string): void {
    if (this.#blocked === undefined) this.#blocked = reason;
  }
}

export interface OfficialToolReceiptBinding {
  readonly cellId: string;
  readonly domain: string;
  readonly taskId: string;
  readonly runtimeSource: string;
  readonly allowedToolNames: readonly string[];
}

export interface ToolReceiptObservation {
  readonly settlementState: ToolSettlementState;
  readonly reason: string;
}

/**
 * Closed adapter for the pinned official Tau2 tool extension. A known receipt
 * means the synchronous server call settled; it never means that no effect
 * occurred. Content and model-authored strings are intentionally ignored.
 */
export class OfficialToolReceiptAdapter {
  readonly #binding: OfficialToolReceiptBinding;
  readonly #allowed: ReadonlySet<string>;
  readonly #seenCallSequences = new Set<number>();

  constructor(binding: OfficialToolReceiptBinding) {
    if (!binding.cellId || !binding.domain || !binding.taskId || !binding.runtimeSource) {
      throw new TypeError("official receipt binding requires cellId, domain, taskId, and runtimeSource");
    }
    if (binding.allowedToolNames.length === 0
      || new Set(binding.allowedToolNames).size !== binding.allowedToolNames.length
      || binding.allowedToolNames.some((name) => !name)) {
      throw new TypeError("official receipt binding requires unique non-empty allowed tool names");
    }
    this.#binding = binding;
    this.#allowed = new Set(binding.allowedToolNames);
  }

  observe(expectedToolCallId: string, toolName: string, isError: boolean, details: unknown): ToolReceiptObservation {
    if (isError) return { settlementState: "unknown", reason: "official tool execution reported an error; effects remain unknown" };
    if (!this.#allowed.has(toolName)) return { settlementState: "unknown", reason: "tool name is outside the pinned official allowlist" };
    if (typeof details !== "object" || details === null || Array.isArray(details)) {
      return { settlementState: "unknown", reason: "official settlement receipt is missing" };
    }
    const receipt = details as Record<string, unknown>;
    if (receipt.official !== true
      || receipt.cellId !== this.#binding.cellId
      || receipt.domain !== this.#binding.domain
      || String(receipt.taskId ?? "") !== this.#binding.taskId
      || receipt.runtimeSource !== this.#binding.runtimeSource) {
      return { settlementState: "unknown", reason: "official settlement receipt identity mismatched the launch binding" };
    }
    if (typeof receipt.toolCallId !== "string" || receipt.toolCallId !== expectedToolCallId) {
      return { settlementState: "unknown", reason: "official settlement receipt tool-call ID mismatched the native event" };
    }
    const sequence = receipt.callSequence;
    if (!Number.isSafeInteger(sequence) || (sequence as number) < 1) {
      return { settlementState: "unknown", reason: "official settlement receipt call sequence is invalid" };
    }
    if (this.#seenCallSequences.has(sequence as number)) {
      return { settlementState: "unknown", reason: "official settlement receipt was replayed" };
    }
    this.#seenCallSequences.add(sequence as number);
    return { settlementState: "execution-settled", reason: "trusted synchronous official tool execution settled; effects are not classified" };
  }
}

/* ==================================================================== *
 * Continuity gate boundary (T20, policy `continuity-boundary-gate-v1`)
 *
 * `ExperimentalToolBoundary` above is frozen: one externally chosen proposal,
 * one application, then consumed. The continuity gate needs the same ownership
 * discipline across *several* boundaries while a policy supplies a different
 * proposal at each one. The classes below add that generalization without
 * changing a byte of the frozen class or its two frozen policies.
 *
 * There is still exactly one application mechanism: both paths drive an
 * `ApplyExactAction` closure, and `createTransactionalApplication` is the
 * single factory for the guarded native model/effort transaction.
 *
 * Contract authority: docs/spec/continuity-and-caching.md §17.1 (ownership is
 * per issuing call; `awaiting_tools` is not quiescence; unknown ownership or
 * side-effect state blocks automatic handoff).
 * ==================================================================== */

/** Status shape consumed by `quiescenceFromStatus` in `./boundary-gate.ts`. */
export type ContinuityBoundaryStatus =
  | { readonly kind: "disabled" | "armed" }
  | { readonly kind: "awaiting_tools"; readonly pendingToolCallIds: readonly string[] }
  | {
      readonly kind: "ready";
      readonly issuingAction: ExactAction;
      readonly issuingToolCallIds: readonly string[];
      readonly completedToolBatches: number;
    }
  | { readonly kind: "blocked"; readonly reason: string };

/**
 * Per-turn tool ownership across repeated boundaries. Identical rules to the
 * frozen class — a second tool-bearing assistant message before its siblings
 * settle, a replayed ID, an unowned result or an unknown settlement receipt all
 * block permanently — but a settled batch re-arms for the next turn instead of
 * consuming the controller.
 */
export class ContinuityGateBoundary {
  readonly #enabled: boolean;
  #issuingAction: ExactAction | undefined;
  #declared = new Set<string>();
  #started = new Set<string>();
  #completed = new Set<string>();
  #owned = new Set<string>();
  #completedToolBatches = 0;
  #ownershipEstablished = false;
  #applying = false;
  #blocked: string | undefined;

  constructor(options: { readonly enabled: boolean }) {
    this.#enabled = options.enabled;
  }

  get status(): ContinuityBoundaryStatus {
    if (!this.#enabled) return { kind: "disabled" };
    if (this.#blocked !== undefined) return { kind: "blocked", reason: this.#blocked };
    if (this.#issuingAction === undefined) return { kind: "armed" };
    const pending = [...this.#declared].filter((id) => !this.#completed.has(id));
    if (pending.length > 0) return { kind: "awaiting_tools", pendingToolCallIds: pending };
    return {
      kind: "ready",
      issuingAction: this.#issuingAction,
      issuingToolCallIds: [...this.#declared],
      completedToolBatches: this.#completedToolBatches,
    };
  }

  get completedToolBatches(): number {
    return this.#completedToolBatches;
  }

  observeAssistantMessage(toolCallIds: readonly string[], issuingAction: ExactAction): void {
    if (!this.#enabled || this.#blocked !== undefined || toolCallIds.length === 0) return;
    if (this.#issuingAction !== undefined || this.#applying) {
      this.#block("a second tool-bearing assistant message arrived before all prior siblings settled");
      return;
    }
    if (new Set(toolCallIds).size !== toolCallIds.length || toolCallIds.some((id) => id.length === 0)) {
      this.#block("assistant message contained invalid or duplicate tool-call IDs");
      return;
    }
    if (toolCallIds.some((id) => this.#owned.has(id))) {
      this.#block("assistant message replayed a prior tool-call ID");
      return;
    }
    this.#ownershipEstablished = true;
    this.#issuingAction = issuingAction;
    this.#declared = new Set(toolCallIds);
    this.#started = new Set();
    this.#completed = new Set();
    for (const id of toolCallIds) this.#owned.add(id);
  }

  observeToolStart(toolCallId: string): void {
    if (!this.#enabled || this.#blocked !== undefined) return;
    if (this.#issuingAction === undefined || !this.#declared.has(toolCallId)) {
      this.#block("tool ownership was not established by the completed assistant message");
      return;
    }
    this.#started.add(toolCallId);
  }

  /** True exactly when this result closed the issuing batch, making the turn quiescent. */
  observeToolResult(toolCallId: string, settlementState: ToolSettlementState): boolean {
    if (!this.#enabled || this.#blocked !== undefined) return false;
    if (!this.#declared.has(toolCallId) || !this.#started.has(toolCallId)) {
      this.#block("tool result had unknown issuing-call ownership");
      return false;
    }
    if (this.#completed.has(toolCallId)) {
      this.#block(`tool ${toolCallId} result was replayed`);
      return false;
    }
    if (settlementState === "unknown") {
      this.#block(`tool ${toolCallId} has a missing, failed, mismatched, or unknown settlement receipt`);
      return false;
    }
    this.#completed.add(toolCallId);
    if (this.#completed.size !== this.#declared.size) return false;
    this.#completedToolBatches += 1;
    return true;
  }

  blockUnknownOwnership(reason: string): void {
    if (!this.#enabled) return;
    this.#block(`continuation ownership is unknown: ${reason}`);
  }

  observeUserControlChange(): void {
    if (!this.#enabled || !this.#ownershipEstablished) return;
    this.#block("newer user model/thinking control superseded the continuity-gate proposal");
  }

  applicationOwnershipIsCurrent(): boolean {
    return this.#applying && this.#blocked === undefined;
  }

  issuingActionMatches(action: ExactAction): boolean {
    return this.#issuingAction !== undefined && sameAction(this.#issuingAction, action);
  }

  ownsToolCall(toolCallId: string): boolean {
    return this.#owned.has(toolCallId);
  }

  /**
   * Drive one application through the shared `ApplyExactAction` contract, then
   * re-arm for the next tool turn. A rejection or exception blocks the
   * controller: an uncertain native mutation never silently continues.
   */
  async applyAt(
    proposal: ExactAction,
    applyExactAction: ApplyExactAction,
  ): Promise<{ readonly kind: "applied" } | { readonly kind: "rejected"; readonly reason: string }> {
    const before = this.status;
    if (before.kind !== "ready") {
      return { kind: "rejected", reason: `boundary is ${before.kind}, not a settled quiescent tool turn` };
    }
    this.#applying = true;
    let result: Awaited<ReturnType<ApplyExactAction>>;
    try {
      result = await applyExactAction(proposal, before.issuingAction, before.issuingToolCallIds);
    } catch {
      this.#applying = false;
      this.#block("native exact-action mutation failed with an exception");
      return { kind: "rejected", reason: this.#blocked! };
    }
    this.#applying = false;
    if (this.#blocked !== undefined) return { kind: "rejected", reason: this.#blocked };
    if (result.kind === "rejected") {
      this.#blocked = result.reason;
      return result;
    }
    this.#rearm();
    return { kind: "applied" };
  }

  /** Re-arm after a boundary that did not switch, so the next turn is observable. */
  releaseTurn(): void {
    if (this.#blocked !== undefined) return;
    this.#rearm();
  }

  #rearm(): void {
    this.#issuingAction = undefined;
    this.#declared = new Set();
    this.#started = new Set();
    this.#completed = new Set();
  }

  #block(reason: string): void {
    if (this.#blocked === undefined) this.#blocked = reason;
  }
}

/** Native control surface the transactional application needs; no Phi types leak in. */
export interface TransactionalApplicationDeps<TModel> {
  /** Exact action currently in force, or undefined when model/effort is unknown. */
  readonly currentAction: () => ExactAction | undefined;
  readonly findModel: (providerId: string, modelId: string) => TModel | undefined;
  readonly setModel: (model: TModel) => Promise<boolean>;
  readonly setEffort: (effort: ExactAction["effort"]) => void;
  /** False as soon as a causally external operator event races the transaction. */
  readonly ownershipIsCurrent: () => boolean;
  readonly issuingActionMatches: (action: ExactAction) => boolean;
  readonly onApplied?: (applied: ExactAction, issuing: ExactAction, issuingToolCallIds: readonly string[]) => void;
}

/**
 * The single guarded native model+effort transaction, in the order established
 * by the frozen continuation policies: issuing-action precondition, registry
 * lookup, model write, effort write, readback, then a rollback attempted only
 * while this process-owned transaction still has authority.
 */
export function createTransactionalApplication<TModel>(
  deps: TransactionalApplicationDeps<TModel>,
): ApplyExactAction {
  return async (target, issuing, issuingToolCallIds) => {
    const before = deps.currentAction();
    if (!deps.ownershipIsCurrent() || before === undefined || !deps.issuingActionMatches(before)) {
      return { kind: "rejected", reason: "current controls no longer match the issuing call" };
    }
    const model = deps.findModel(target.providerId, target.modelId);
    if (model === undefined) return { kind: "rejected", reason: "exact target is absent from the live Phi registry" };

    const accepted = await deps.setModel(model);
    if (!deps.ownershipIsCurrent()) {
      return { kind: "rejected", reason: "operator control changed during model mutation; rollback was not attempted" };
    }
    if (!accepted) return { kind: "rejected", reason: "native pi.setModel rejected the target" };

    deps.setEffort(target.effort);
    if (!deps.ownershipIsCurrent()) {
      return { kind: "rejected", reason: "operator control changed during effort mutation; rollback was not attempted" };
    }
    const after = deps.currentAction();
    if (after !== undefined && sameAction(after, target)) {
      deps.onApplied?.(target, issuing, issuingToolCallIds);
      return { kind: "applied" };
    }

    if (!deps.ownershipIsCurrent()) {
      return { kind: "rejected", reason: "exact-action readback mismatched after ownership changed; rollback forbidden" };
    }
    const priorModel = deps.findModel(issuing.providerId, issuing.modelId);
    if (priorModel === undefined) {
      return { kind: "rejected", reason: "exact-action readback mismatched and prior model is unavailable" };
    }
    const restored = await deps.setModel(priorModel);
    if (!deps.ownershipIsCurrent()) {
      return { kind: "rejected", reason: "operator control changed during rollback; no further restoration write was attempted" };
    }
    if (restored) deps.setEffort(issuing.effort);
    return { kind: "rejected", reason: "native exact-action readback mismatched; guarded baseline restoration attempted" };
  };
}
