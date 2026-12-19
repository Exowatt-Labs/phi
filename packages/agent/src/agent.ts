import {
	type ClientIdentity,
	createInitialSystemMessage,
	getCurrentSystemMessage,
	getCurrentSystemPrompt,
	type ImageContent,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type TextContent,
	type ThinkingBudgets,
	type Transport,
	toToolDeclaration,
} from "@earendil-works/pi-ai";
import { runAgentLoop, runAgentLoopContinue } from "./agent-loop.ts";
import { STEP_INTERRUPTED_MESSAGE, StepInterruptController } from "./step-interrupt.ts";
import { getDefaultStreamFn } from "./stream-fn.ts";
import type {
	AfterToolCallContext,
	AfterToolCallResult,
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentLoopTurnUpdate,
	AgentMessage,
	AgentState,
	AgentTool,
	BeforeToolCallContext,
	BeforeToolCallResult,
	FinishTurn,
	PrepareNextTurnContext,
	PrepareRequest,
	QueueMode,
	StreamFn,
	ToolExecutionMode,
} from "./types.ts";

export type { QueueMode } from "./types.ts";

function defaultConvertToLlm(messages: AgentMessage[]): Message[] {
	return messages.filter(
		(message) =>
			message.role === "system" ||
			message.role === "user" ||
			message.role === "assistant" ||
			message.role === "toolResult",
	);
}

const EMPTY_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const DEFAULT_MODEL = {
	id: "unknown",
	name: "unknown",
	api: "unknown",
	provider: "unknown",
	baseUrl: "",
	reasoning: false,
	input: [],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 0,
	maxTokens: 0,
} satisfies Model<any>;

type MutableAgentState = Omit<AgentState, "isStreaming" | "streamingMessage" | "pendingToolCalls" | "errorMessage"> & {
	isStreaming: boolean;
	streamingMessage?: AgentMessage;
	pendingToolCalls: Set<string>;
	errorMessage?: string;
};

/** Initial state for {@link Agent}. `systemPrompt` and `tools` become the leading system message unless `messages` already starts with one. */
export type AgentInitialState = Partial<
	Omit<AgentState, "pendingToolCalls" | "isStreaming" | "streamingMessage" | "errorMessage">
>;

function createMutableAgentState(initialState?: AgentInitialState): MutableAgentState {
	let tools = initialState?.tools?.slice() ?? [];
	let messages = initialState?.messages?.slice() ?? [];
	const initialMessage = createInitialSystemMessage(initialState?.systemPrompt, tools.map(toToolDeclaration));
	if (messages[0]?.role !== "system" && initialMessage) messages.unshift(initialMessage);

	return {
		get systemPrompt() {
			return getCurrentSystemPrompt(messages);
		},
		model: initialState?.model ?? DEFAULT_MODEL,
		thinkingLevel: initialState?.thinkingLevel ?? "off",
		get tools() {
			return tools;
		},
		set tools(nextTools: AgentTool<any>[]) {
			tools = nextTools.slice();
		},
		get messages() {
			return messages;
		},
		set messages(nextMessages: AgentMessage[]) {
			messages = nextMessages.slice();
		},
		isStreaming: false,
		streamingMessage: undefined,
		pendingToolCalls: new Set<string>(),
		errorMessage: undefined,
	};
}

/** Options for constructing an {@link Agent}. */
export interface AgentOptions {
	initialState?: AgentInitialState;
	convertToLlm?: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;
	transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>;
	streamFn: StreamFn;
	getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
	onProviderDispatch?: AgentLoopConfig["onProviderDispatch"];
	resolveToolCall?: AgentLoopConfig["resolveToolCall"];
	onPayload?: SimpleStreamOptions["onPayload"];
	onResponse?: SimpleStreamOptions["onResponse"];
	onProviderStreamEvent?: SimpleStreamOptions["onProviderStreamEvent"];
	beforeToolCall?: (context: BeforeToolCallContext, signal?: AbortSignal) => Promise<BeforeToolCallResult | undefined>;
	afterToolCall?: (context: AfterToolCallContext, signal?: AbortSignal) => Promise<AfterToolCallResult | undefined>;
	finishTurn?: FinishTurn;
	prepareRequest?: PrepareRequest;
	prepareNextTurn?: (
		signal?: AbortSignal,
	) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
	prepareNextTurnWithContext?: (
		context: PrepareNextTurnContext,
		signal?: AbortSignal,
	) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
	steeringMode?: QueueMode;
	followUpMode?: QueueMode;
	sessionId?: string;
	thinkingBudgets?: ThinkingBudgets;
	transport?: Transport;
	maxRetryDelayMs?: number;
	toolExecution?: ToolExecutionMode;
	/**
	 * How requests identify the app to providers, merged field by field over `DEFAULT_AGENT_IDENTITY`
	 * (`{ attribution: PI_ATTRIBUTION }`). Pass `{ attribution: null }` to send no attribution headers.
	 */
	identity?: ClientIdentity;
}

/** Options for {@link Agent.steer} and {@link Agent.followUp}. */
export interface QueueMessageOptions {
	/** Drop the message when the host aborts the run (`removeQueuedMessagesForHostAbort()`). */
	discardOnHostAbort?: boolean;
	/**
	 * phi: a background message (agent-to-agent traffic, not the user's input). It waits behind every
	 * foreground message of its queue, is delivered together with the other background messages of that
	 * queue (whatever the queue mode), and never makes `interruptStep()` fire on its own.
	 */
	background?: boolean;
}

type PendingAgentMessage = {
	message: AgentMessage;
	discardOnHostAbort: boolean;
	background: boolean;
};

/**
 * A steering or follow-up queue. A selection takes foreground messages first, respecting the queue
 * mode; only when no foreground message is queued does it take the background messages, all at once.
 * Each group keeps its arrival order.
 */
class PendingMessageQueue {
	private messages: PendingAgentMessage[] = [];
	public mode: QueueMode;

	constructor(mode: QueueMode) {
		this.mode = mode;
	}

	enqueue(message: AgentMessage, options?: QueueMessageOptions): void {
		this.messages.push({
			message,
			discardOnHostAbort: options?.discardOnHostAbort ?? false,
			background: options?.background ?? false,
		});
	}

	hasItems(): boolean {
		return this.messages.length > 0;
	}

	hasForegroundItems(): boolean {
		return this.messages.some(({ background }) => !background);
	}

	peek(): AgentMessage[] {
		return this.select(false).map(({ message }) => message);
	}

	/**
	 * Take the messages selected for the next turn. `all` (a step interrupt's poll) takes every queued
	 * message whatever the mode: the foreground ones, then the background ones.
	 */
	drain(all = false): AgentMessage[] {
		const selected = this.select(all);
		if (selected.length === 0) return [];
		const taken = new Set(selected);
		this.messages = this.messages.filter((pending) => !taken.has(pending));
		return selected.map(({ message }) => message);
	}

	private select(all: boolean): PendingAgentMessage[] {
		const foreground = this.messages.filter(({ background }) => !background);
		const background = this.messages.filter(({ background }) => background);
		if (all) return [...foreground, ...background];
		if (foreground.length > 0) return this.mode === "all" ? foreground : foreground.slice(0, 1);
		return background;
	}

	clear(): void {
		this.messages = [];
	}

	remove(predicate: (message: AgentMessage) => boolean): AgentMessage[] {
		const removed: AgentMessage[] = [];
		this.messages = this.messages.filter(({ message }) => {
			if (!predicate(message)) return true;
			removed.push(message);
			return false;
		});
		return removed;
	}

	removeForHostAbort(): AgentMessage[] {
		const removed = this.messages
			.filter(({ discardOnHostAbort }) => discardOnHostAbort)
			.map(({ message }) => message);
		if (removed.length > 0) this.messages = this.messages.filter(({ discardOnHostAbort }) => !discardOnHostAbort);
		return removed;
	}
}

type ActiveRun = {
	promise: Promise<void>;
	resolve: () => void;
	abortController: AbortController;
	stepInterrupt: StepInterruptController;
};

/**
 * Stateful wrapper around the low-level agent loop.
 *
 * `Agent` owns the current transcript, emits lifecycle events, executes tools,
 * and exposes queueing APIs for steering and follow-up messages.
 */
/** Options for {@link Agent.continue}. */
export interface ContinueOptions {
	/**
	 * phi: when the last message is a custom message, deliver queued steering/follow-up input first
	 * instead of running a continuation from it. Default: only an assistant tail drains the queues.
	 */
	queuedInputFirst?: boolean;
}

export class Agent {
	private _state: MutableAgentState;
	private readonly listeners = new Set<(event: AgentEvent, signal: AbortSignal) => Promise<void> | void>();
	private readonly steeringQueue: PendingMessageQueue;
	private readonly followUpQueue: PendingMessageQueue;

	public convertToLlm: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;
	public transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>;
	public streamFunction: StreamFn;
	public getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
	public onProviderDispatch?: AgentLoopConfig["onProviderDispatch"];
	public resolveToolCall?: AgentLoopConfig["resolveToolCall"];
	public onPayload?: SimpleStreamOptions["onPayload"];
	public onResponse?: SimpleStreamOptions["onResponse"];
	public onProviderStreamEvent?: SimpleStreamOptions["onProviderStreamEvent"];
	public beforeToolCall?: (
		context: BeforeToolCallContext,
		signal?: AbortSignal,
	) => Promise<BeforeToolCallResult | undefined>;
	public afterToolCall?: (
		context: AfterToolCallContext,
		signal?: AbortSignal,
	) => Promise<AfterToolCallResult | undefined>;
	public finishTurn?: FinishTurn;
	public prepareRequest?: PrepareRequest;
	public prepareNextTurn?: (
		signal?: AbortSignal,
	) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
	public prepareNextTurnWithContext?: (
		context: PrepareNextTurnContext,
		signal?: AbortSignal,
	) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
	private activeRun?: ActiveRun;
	private queueDeliverySuspended = false;
	/**
	 * phi: a step interrupt the last run accepted but could not deliver, because a provider error ended
	 * that run first. The next run (the host's retry, or its continuation with the queued steering)
	 * delivers every queued steering message at its first poll.
	 */
	private carriedStepInterrupt = false;
	/** Session identifier forwarded to providers for cache-aware backends. */
	public sessionId?: string;
	/** Optional per-level thinking token budgets forwarded to the stream function. */
	public thinkingBudgets?: ThinkingBudgets;
	/** Preferred transport forwarded to the stream function. */
	public transport: Transport;
	/** Optional cap for provider-requested retry delays. */
	public maxRetryDelayMs?: number;
	/** Tool execution strategy for assistant messages that contain multiple tool calls. */
	public toolExecution: ToolExecutionMode;
	/** Request identity forwarded to the stream function, over `DEFAULT_AGENT_IDENTITY`. */
	public identity?: ClientIdentity;

	constructor(options: AgentOptions) {
		// Older compiled consumers may omit options or streamFn even though the current API requires them.
		const runtimeOptions: Partial<AgentOptions> = options ?? {};
		this._state = createMutableAgentState(runtimeOptions.initialState);
		this.convertToLlm = runtimeOptions.convertToLlm ?? defaultConvertToLlm;
		this.transformContext = runtimeOptions.transformContext;
		this.streamFunction = runtimeOptions.streamFn ?? getDefaultStreamFn();
		this.getApiKey = runtimeOptions.getApiKey;
		this.onProviderDispatch = runtimeOptions.onProviderDispatch;
		this.resolveToolCall = runtimeOptions.resolveToolCall;
		this.onPayload = runtimeOptions.onPayload;
		this.onResponse = runtimeOptions.onResponse;
		this.onProviderStreamEvent = runtimeOptions.onProviderStreamEvent;
		this.beforeToolCall = runtimeOptions.beforeToolCall;
		this.afterToolCall = runtimeOptions.afterToolCall;
		this.finishTurn = runtimeOptions.finishTurn;
		this.prepareRequest = runtimeOptions.prepareRequest;
		this.prepareNextTurn = runtimeOptions.prepareNextTurn;
		this.prepareNextTurnWithContext = runtimeOptions.prepareNextTurnWithContext;
		this.steeringQueue = new PendingMessageQueue(runtimeOptions.steeringMode ?? "one-at-a-time");
		this.followUpQueue = new PendingMessageQueue(runtimeOptions.followUpMode ?? "one-at-a-time");
		this.sessionId = runtimeOptions.sessionId;
		this.thinkingBudgets = runtimeOptions.thinkingBudgets;
		this.transport = runtimeOptions.transport ?? "auto";
		this.maxRetryDelayMs = runtimeOptions.maxRetryDelayMs;
		this.toolExecution = runtimeOptions.toolExecution ?? "parallel";
		this.identity = runtimeOptions.identity;
	}

	/**
	 * Subscribe to agent lifecycle events.
	 *
	 * Listener promises are awaited in subscription order and are included in
	 * the current run's settlement. Listeners also receive the active abort
	 * signal for the current run.
	 *
	 * `agent_end` is the final emitted event for a run, but the agent does not
	 * become idle until all awaited listeners for that event have settled.
	 */
	subscribe(listener: (event: AgentEvent, signal: AbortSignal) => Promise<void> | void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/**
	 * Current agent state.
	 *
	 * Assigning `state.tools` or `state.messages` copies the provided top-level array.
	 */
	get state(): AgentState {
		return this._state;
	}

	/** Controls how queued steering messages are drained. */
	set steeringMode(mode: QueueMode) {
		this.steeringQueue.mode = mode;
	}

	get steeringMode(): QueueMode {
		return this.steeringQueue.mode;
	}

	/** Controls how queued follow-up messages are drained. */
	set followUpMode(mode: QueueMode) {
		this.followUpQueue.mode = mode;
	}

	get followUpMode(): QueueMode {
		return this.followUpQueue.mode;
	}

	/**
	 * Queue a message to be injected after the current assistant turn finishes. A `background`
	 * message waits behind every foreground one (see {@link QueueMessageOptions.background}).
	 */
	steer(message: AgentMessage, options?: QueueMessageOptions): void {
		this.steeringQueue.enqueue(message, options);
	}

	/**
	 * Queue a message to run only after the agent would otherwise stop. A `background` message waits
	 * behind every foreground one (see {@link QueueMessageOptions.background}).
	 */
	followUp(message: AgentMessage, options?: QueueMessageOptions): void {
		this.followUpQueue.enqueue(message, options);
	}

	/** Remove all queued steering messages. */
	clearSteeringQueue(): void {
		this.steeringQueue.clear();
		this.carriedStepInterrupt = false;
	}

	/** Remove all queued follow-up messages. */
	clearFollowUpQueue(): void {
		this.followUpQueue.clear();
	}

	/**
	 * Remove all queued steering and follow-up messages. phi: messages `keep` accepts stay queued (a
	 * host keeps agent-to-agent traffic when the user clears their own queued input).
	 */
	clearAllQueues(keep?: (message: AgentMessage) => boolean): void {
		if (keep) {
			this.removeQueuedMessages((message) => !keep(message));
			this.carriedStepInterrupt = false;
			return;
		}
		this.clearSteeringQueue();
		this.clearFollowUpQueue();
	}

	/** Remove queued steering and follow-up messages matching `predicate`; returns the removed messages. */
	removeQueuedMessages(predicate: (message: AgentMessage) => boolean): AgentMessage[] {
		return [...this.steeringQueue.remove(predicate), ...this.followUpQueue.remove(predicate)];
	}

	/** Pause or resume delivery from both queues without changing their contents. */
	setQueueDeliverySuspended(suspended: boolean): void {
		this.queueDeliverySuspended = suspended;
	}

	/** Remove queued messages explicitly marked for removal when a host aborts. */
	removeQueuedMessagesForHostAbort(): AgentMessage[] {
		return [...this.steeringQueue.removeForHostAbort(), ...this.followUpQueue.removeForHostAbort()];
	}

	/** Returns true when either queue still contains pending messages. */
	hasQueuedMessages(): boolean {
		return this.steeringQueue.hasItems() || this.followUpQueue.hasItems();
	}

	/**
	 * Returns true when the steering queue still contains pending messages. The loop drains it at a
	 * steering poll and delivers the drained messages with its next request.
	 */
	hasQueuedSteeringMessages(): boolean {
		return this.steeringQueue.hasItems();
	}

	/**
	 * phi: returns true when the steering queue holds a foreground (non-`background`) message: input
	 * that a step interrupt delivers now. Background messages alone never interrupt a step.
	 */
	hasQueuedForegroundSteeringMessages(): boolean {
		return this.steeringQueue.hasForegroundItems();
	}

	/** phi: returns true when either queue holds a foreground (non-`background`) message. */
	hasQueuedForegroundMessages(): boolean {
		return this.steeringQueue.hasForegroundItems() || this.followUpQueue.hasForegroundItems();
	}

	/** Preview the messages selected for the next turn without consuming them. */
	peekQueuedMessages(): AgentMessage[] {
		const steering = this.steeringQueue.peek();
		return steering.length > 0 ? steering : this.followUpQueue.peek();
	}

	/** Active abort signal for the current run, if any. */
	get signal(): AbortSignal | undefined {
		return this.activeRun?.abortController.signal;
	}

	/** Abort the current run, if one is active. */
	abort(): void {
		this.carriedStepInterrupt = false;
		this.activeRun?.abortController.abort();
	}

	/**
	 * phi: interrupt the current step (assistant stream or tool batch) so queued steering messages are
	 * delivered now, within the same run: all of them, even in "one-at-a-time" mode (foreground first,
	 * then background). Only a queued foreground steering message makes it fire: background (agent)
	 * messages alone never cut a step.
	 *
	 * A cut-off stream keeps its partial message (stop reason "aborted", `errorMessage`
	 * `STEP_INTERRUPTED_MESSAGE`, tool calls dropped) and runs no tools; providers replay its text
	 * marked as cut off. In a tool batch every call gets a result: running calls see the abort on their
	 * signal, and the loop waits for each to settle (a tool that ignores its signal holds the interrupt
	 * until it returns). A call that then fails or throws gets an error result starting with
	 * `STEP_INTERRUPTED_MESSAGE` followed by its own output; a call that returns normally keeps its
	 * result; calls that had not started do not run and get that error. Between steps, the steering goes
	 * into the next request without aborting anything. The run then goes on (one `agent_end` in the
	 * end); `abort()` still ends it. If the steering was unqueued before the loop polled, the step ends
	 * as it would have: the model answers the tool results, or a cut-off reply ends the run unless
	 * follow-ups are queued.
	 *
	 * A provider error that comes back before the interrupt can cut the stream off ends the run as
	 * usual (the host retries or falls back); the request carries over and the next run delivers every
	 * queued steering message at its first poll.
	 *
	 * Returns false and does nothing when no run is active or finishing it has begun, no foreground
	 * message is steering-queued, or queue delivery is suspended.
	 */
	interruptStep(): boolean {
		const run = this.activeRun;
		if (!run || run.abortController.signal.aborted) return false;
		if (this.queueDeliverySuspended || !this.steeringQueue.hasForegroundItems()) return false;
		return run.stepInterrupt.interrupt();
	}

	/**
	 * Resolve when the current run and all awaited event listeners have finished.
	 *
	 * This resolves after `agent_end` listeners settle.
	 */
	waitForIdle(): Promise<void> {
		return this.activeRun?.promise ?? Promise.resolve();
	}

	/** Clear conversation state and queues while retaining the replayed prompt/tool baseline. */
	reset(): void {
		if (this.activeRun) {
			throw new Error("Agent is already processing. Wait for completion before resetting.");
		}

		const baseline = getCurrentSystemMessage(this._state.messages);
		this._state.messages = baseline ? [baseline] : [];
		this._state.isStreaming = false;
		this._state.streamingMessage = undefined;
		this._state.pendingToolCalls = new Set<string>();
		this._state.errorMessage = undefined;
		this.clearFollowUpQueue();
		this.clearSteeringQueue();
	}

	/** Start a new prompt from text, a single message, or a batch of messages. */
	async prompt(message: AgentMessage | AgentMessage[]): Promise<void>;
	async prompt(input: string, images?: ImageContent[]): Promise<void>;
	async prompt(input: string | AgentMessage | AgentMessage[], images?: ImageContent[]): Promise<void> {
		if (this.activeRun) {
			throw new Error(
				"Agent is already processing a prompt. Use steer() or followUp() to queue messages, or wait for completion.",
			);
		}
		const messages = this.normalizePromptInput(input, images);
		await this.runPromptMessages(messages);
	}

	/** Continue from the current transcript. The last message must be a user or tool-result message. */
	async continue(options: ContinueOptions = {}): Promise<void> {
		if (this.activeRun) {
			throw new Error("Agent is already processing. Wait for completion before continuing.");
		}

		const lastMessage = this._state.messages[this._state.messages.length - 1];
		if (!lastMessage || this._state.messages.every((message) => message.role === "system")) {
			throw new Error("No messages to continue from");
		}

		// phi: a host may continue from a custom message with queued input first (its context-window
		// rollover marker: the queued follow-up opens the new window instead of a bare continuation).
		// The `custom` role is declared by the host's CustomAgentMessages augmentation, not here.
		const queuedInputFirst =
			lastMessage.role === "assistant" ||
			(options.queuedInputFirst === true && (lastMessage.role as string) === "custom");
		if (queuedInputFirst && !this.queueDeliverySuspended) {
			// An interrupt the last run could not deliver asked for every queued steering message.
			const queuedSteering = this.steeringQueue.drain(this.carriedStepInterrupt);
			if (queuedSteering.length > 0) {
				await this.runPromptMessages(queuedSteering, { skipInitialSteeringPoll: true });
				return;
			}

			const queuedFollowUps = this.followUpQueue.drain();
			if (queuedFollowUps.length > 0) {
				await this.runPromptMessages(queuedFollowUps);
				return;
			}
		}

		if (lastMessage.role === "assistant") throw new Error("Cannot continue from message role: assistant");
		await this.runContinuation();
	}

	private normalizePromptInput(
		input: string | AgentMessage | AgentMessage[],
		images?: ImageContent[],
	): AgentMessage[] {
		if (Array.isArray(input)) {
			return input;
		}

		if (typeof input !== "string") {
			return [input];
		}

		const content: Array<TextContent | ImageContent> = [{ type: "text", text: input }];
		if (images && images.length > 0) {
			content.push(...images);
		}
		return [{ role: "user", content, timestamp: Date.now() }];
	}

	private async runPromptMessages(
		messages: AgentMessage[],
		options: { skipInitialSteeringPoll?: boolean } = {},
	): Promise<void> {
		await this.runWithLifecycle(async (signal, stepInterrupt) => {
			await runAgentLoop(
				messages,
				this.createContextSnapshot(),
				this.createLoopConfig({ ...options, stepInterrupt }),
				(event) => this.processEvents(event),
				signal,
				this.streamFunction,
			);
		});
	}

	private async runContinuation(): Promise<void> {
		await this.runWithLifecycle(async (signal, stepInterrupt) => {
			await runAgentLoopContinue(
				this.createContextSnapshot(),
				this.createLoopConfig({ stepInterrupt }),
				(event) => this.processEvents(event),
				signal,
				this.streamFunction,
			);
		});
	}

	private createContextSnapshot(): AgentContext {
		return {
			messages: this._state.messages.slice(),
			tools: this._state.tools.slice(),
		};
	}

	private createLoopConfig(
		options: { skipInitialSteeringPoll?: boolean; stepInterrupt?: StepInterruptController } = {},
	): AgentLoopConfig {
		let skipInitialSteeringPoll = options.skipInitialSteeringPoll === true;
		return {
			model: this._state.model,
			reasoning: this._state.thinkingLevel === "off" ? undefined : this._state.thinkingLevel,
			sessionId: this.sessionId,
			onPayload: this.onPayload,
			onResponse: this.onResponse,
			onProviderStreamEvent: this.onProviderStreamEvent,
			transport: this.transport,
			thinkingBudgets: this.thinkingBudgets,
			maxRetryDelayMs: this.maxRetryDelayMs,
			identity: this.identity,
			toolExecution: this.toolExecution,
			beforeToolCall: this.beforeToolCall,
			resolveToolCall: this.resolveToolCall,
			afterToolCall: this.afterToolCall,
			finishTurn: this.finishTurn,
			prepareRequest: this.prepareRequest,
			prepareNextTurn:
				this.prepareNextTurnWithContext || this.prepareNextTurn
					? async (context) => {
							if (this.prepareNextTurnWithContext) {
								return await this.prepareNextTurnWithContext(context, this.signal);
							}
							return await this.prepareNextTurn?.(this.signal);
						}
					: undefined,
			convertToLlm: this.convertToLlm,
			transformContext: this.transformContext,
			getApiKey: this.getApiKey,
			onProviderDispatch: this.onProviderDispatch,
			getSteeringMessages: async (poll) => {
				if (this.queueDeliverySuspended) return [];
				// An interrupt's poll always delivers: it asked for the queue that is there now.
				if (skipInitialSteeringPoll && poll?.all !== true) {
					skipInitialSteeringPoll = false;
					return [];
				}
				skipInitialSteeringPoll = false;
				return this.steeringQueue.drain(poll?.all === true);
			},
			stepInterrupt: options.stepInterrupt,
			getFollowUpMessages: async () => {
				if (this.queueDeliverySuspended) return [];
				return this.followUpQueue.drain();
			},
		};
	}

	private async runWithLifecycle(
		executor: (signal: AbortSignal, stepInterrupt: StepInterruptController) => Promise<void>,
	): Promise<void> {
		if (this.activeRun) {
			throw new Error("Agent is already processing.");
		}

		const abortController = new AbortController();
		const stepInterrupt = new StepInterruptController();
		let resolvePromise = () => {};
		const promise = new Promise<void>((resolve) => {
			resolvePromise = resolve;
		});
		this.activeRun = { promise, resolve: resolvePromise, abortController, stepInterrupt };
		// phi: an interrupt the last run accepted but could not deliver goes into this run's first poll.
		if (this.carriedStepInterrupt) {
			this.carriedStepInterrupt = false;
			if (this.steeringQueue.hasForegroundItems()) stepInterrupt.interrupt();
		}

		this._state.isStreaming = true;
		this._state.streamingMessage = undefined;
		this._state.errorMessage = undefined;

		try {
			await executor(abortController.signal, stepInterrupt);
		} catch (error) {
			stepInterrupt.close();
			await this.handleRunFailure(error, abortController.signal.aborted);
		} finally {
			this.finishRun();
		}
	}

	private async handleRunFailure(error: unknown, aborted: boolean): Promise<void> {
		const failureMessage = {
			role: "assistant",
			content: [{ type: "text", text: "" }],
			api: this._state.model.api,
			provider: this._state.model.provider,
			model: this._state.model.id,
			usage: EMPTY_USAGE,
			stopReason: aborted ? "aborted" : "error",
			errorMessage: error instanceof Error ? error.message : String(error),
			timestamp: Date.now(),
		} satisfies AgentMessage;
		await this.processEvents({ type: "message_start", message: failureMessage });
		await this.processEvents({ type: "message_end", message: failureMessage });
		await this.processEvents({ type: "turn_end", message: failureMessage, toolResults: [] });
		await this.processEvents({ type: "agent_end", messages: [failureMessage] });
	}

	private finishRun(): void {
		const run = this.activeRun;
		run?.stepInterrupt.close();
		// An interrupt a provider error kept from being delivered goes into the next run.
		this.carriedStepInterrupt = run?.stepInterrupt.undelivered === true && !run.abortController.signal.aborted;
		this._state.isStreaming = false;
		this._state.streamingMessage = undefined;
		this._state.pendingToolCalls = new Set<string>();
		this.activeRun?.resolve();
		this.activeRun = undefined;
	}

	/**
	 * Reduce internal state for a loop event, then await listeners.
	 *
	 * `agent_end` only means no further loop events will be emitted. The run is
	 * considered idle later, after all awaited listeners for `agent_end` finish
	 * and `finishRun()` clears runtime-owned state.
	 */
	private async processEvents(event: AgentEvent): Promise<void> {
		switch (event.type) {
			case "message_start":
				this._state.streamingMessage = event.message;
				break;

			case "message_update":
				this._state.streamingMessage = event.message;
				break;

			case "message_end":
				this._state.streamingMessage = undefined;
				this._state.messages.push(event.message);
				break;

			case "tool_execution_start": {
				const pendingToolCalls = new Set(this._state.pendingToolCalls);
				pendingToolCalls.add(event.toolCallId);
				this._state.pendingToolCalls = pendingToolCalls;
				break;
			}

			case "tool_execution_end": {
				const pendingToolCalls = new Set(this._state.pendingToolCalls);
				pendingToolCalls.delete(event.toolCallId);
				this._state.pendingToolCalls = pendingToolCalls;
				break;
			}

			case "turn_end":
				// A stream cut off by a step interrupt is not an error of the run.
				if (
					event.message.role === "assistant" &&
					event.message.errorMessage &&
					event.message.errorMessage !== STEP_INTERRUPTED_MESSAGE
				) {
					this._state.errorMessage = event.message.errorMessage;
				}
				break;

			case "agent_end":
				this._state.streamingMessage = undefined;
				break;
		}

		const signal = this.activeRun?.abortController.signal;
		if (!signal) {
			throw new Error("Agent listener invoked outside active run");
		}
		for (const listener of this.listeners) {
			await listener(event, signal);
		}
	}
}
