import type { Api, AssistantMessage, FetchFunction, Model, StreamOptions } from "../types.ts";
import { AssistantMessageEventStream } from "./event-stream.ts";

/** Default raw-transport inactivity window before a stream is considered dead. */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 180_000;

/** How long after aborting the transport to wait for its terminal event. */
const DEFAULT_SETTLE_GRACE_MS = 1_000;
const STREAM_IDLE_GUARDED = Symbol("streamIdleGuarded");
const RAW_FETCH_STREAM_APIS = new Set<Api>([
	"anthropic-messages",
	"azure-openai-responses",
	"mistral-conversations",
	"openai-codex-responses",
	"openai-completions",
	"openai-responses",
	"pi-messages",
]);

let defaultIdleTimeoutMs = DEFAULT_STREAM_IDLE_TIMEOUT_MS;

/** A typed transport failure used when a model stream stops producing raw data. */
export class StreamIdleTimeoutError extends Error {
	readonly provider: string;
	readonly model: string;
	readonly idleTimeoutMs: number;

	constructor(provider: string, model: string, idleTimeoutMs: number) {
		const seconds = idleTimeoutMs / 1000;
		super(`no data from ${provider}/${model} for ${Number.isInteger(seconds) ? seconds : seconds.toFixed(3)}s`);
		this.name = "StreamIdleTimeoutError";
		this.provider = provider;
		this.model = model;
		this.idleTimeoutMs = idleTimeoutMs;
	}
}

export function isStreamIdleTimeoutError(error: unknown): boolean {
	return (
		error instanceof StreamIdleTimeoutError ||
		(typeof error === "string" && error.startsWith(`${StreamIdleTimeoutError.name}:`))
	);
}

/** Set the process-wide default. Per-call `StreamOptions.idleTimeoutMs` wins. */
export function setDefaultStreamIdleTimeoutMs(ms: number | undefined): void {
	defaultIdleTimeoutMs = ms === undefined ? DEFAULT_STREAM_IDLE_TIMEOUT_MS : ms;
}

export function getDefaultStreamIdleTimeoutMs(): number {
	return defaultIdleTimeoutMs;
}

/** Resolve the effective timeout for a call. Non-positive and non-finite values disable it. */
export function resolveStreamIdleTimeoutMs(optionMs: number | undefined): number {
	const ms = optionMs ?? defaultIdleTimeoutMs;
	return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

export interface StreamIdleGuardOptions {
	idleTimeoutMs: number;
	abortTransport: () => void;
	callerSignal?: AbortSignal;
	model?: Model<Api>;
	settleGraceMs?: number;
}

interface StreamActivity {
	touch(): void;
	subscribe(listener: () => void): () => void;
}

function createStreamActivity(): StreamActivity {
	const listeners = new Set<() => void>();
	return {
		touch(): void {
			for (const listener of listeners) listener();
		},
		subscribe(listener: () => void): () => void {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}

function trackResponseBody(response: Response, activity: StreamActivity): Response {
	if (!response.body) return response;
	const body = response.body;
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	const trackedBody = new ReadableStream<Uint8Array>({
		async pull(controller): Promise<void> {
			reader ??= body.getReader();
			const { done, value } = await reader.read();
			if (done) {
				controller.close();
				return;
			}
			if (value.byteLength > 0) activity.touch();
			controller.enqueue(value);
		},
		async cancel(reason): Promise<void> {
			if (reader) await reader.cancel(reason);
			else await body.cancel(reason);
		},
	});

	const trackedResponse = new Response(trackedBody, {
		headers: response.headers,
		status: response.status,
		statusText: response.statusText,
	});
	Object.defineProperties(trackedResponse, {
		url: { value: response.url },
		redirected: { value: response.redirected },
		type: { value: response.type },
	});
	return trackedResponse;
}

function wrapFetch(fetch: FetchFunction, activity: StreamActivity): FetchFunction {
	return async (input, init) => trackResponseBody(await fetch(input, init), activity);
}

function buildIdleTimeoutMessage(
	base: AssistantMessage | undefined,
	options: StreamIdleGuardOptions,
	error: StreamIdleTimeoutError,
): AssistantMessage {
	const skeleton: AssistantMessage = base
		? { ...base, content: base.content ?? [] }
		: {
				role: "assistant",
				content: [],
				api: options.model?.api ?? "openai-completions",
				provider: options.model?.provider ?? "unknown",
				model: options.model?.id ?? "unknown",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "error",
				timestamp: Date.now(),
			};
	skeleton.stopReason = "error";
	skeleton.errorMessage = error.toString();
	skeleton.providerErrorMessage = skeleton.errorMessage;
	return skeleton;
}

function guardStreamIdleWithActivity(
	source: AssistantMessageEventStream,
	options: StreamIdleGuardOptions,
	activity: StreamActivity,
): AssistantMessageEventStream {
	const guarded = new AssistantMessageEventStream();
	const settleGraceMs = options.settleGraceMs ?? DEFAULT_SETTLE_GRACE_MS;
	const timeoutError = new StreamIdleTimeoutError(
		options.model?.provider ?? "unknown",
		options.model?.id ?? "unknown",
		options.idleTimeoutMs,
	);
	let idleTripped = false;
	let finished = false;
	let lastPartial: AssistantMessage | undefined;
	let idleTimer: ReturnType<typeof setTimeout> | undefined;
	let settleTimer: ReturnType<typeof setTimeout> | undefined;

	const clearTimers = (): void => {
		if (idleTimer !== undefined) clearTimeout(idleTimer);
		if (settleTimer !== undefined) clearTimeout(settleTimer);
		idleTimer = undefined;
		settleTimer = undefined;
	};
	const unsubscribe = activity.subscribe(() => armIdleTimer());

	const finish = (event: Parameters<AssistantMessageEventStream["push"]>[0]): void => {
		if (finished) return;
		finished = true;
		clearTimers();
		unsubscribe();
		guarded.push(event);
		guarded.end();
	};

	const onIdleTimeout = (): void => {
		if (finished || options.callerSignal?.aborted) return;
		idleTripped = true;
		try {
			options.abortTransport();
		} catch {
			// A dead transport must not prevent the typed timeout from surfacing.
		}
		settleTimer = setTimeout(() => {
			finish({ type: "error", reason: "error", error: buildIdleTimeoutMessage(lastPartial, options, timeoutError) });
		}, settleGraceMs);
		settleTimer.unref?.();
	};

	function armIdleTimer(): void {
		if (finished || idleTripped || options.callerSignal?.aborted) return;
		if (idleTimer !== undefined) clearTimeout(idleTimer);
		idleTimer = setTimeout(onIdleTimeout, options.idleTimeoutMs);
		idleTimer.unref?.();
	}

	armIdleTimer();

	void (async () => {
		try {
			for await (const event of source) {
				if (finished) return;
				if ("partial" in event && event.partial) lastPartial = event.partial;

				if (event.type === "error" || event.type === "done") {
					if (idleTripped && !options.callerSignal?.aborted && event.type === "error") {
						finish({
							type: "error",
							reason: "error",
							error: buildIdleTimeoutMessage(event.error, options, timeoutError),
						});
					} else {
						finish(event);
					}
					return;
				}

				activity.touch();
				guarded.push(event);
			}
			if (!finished) {
				if (idleTripped && !options.callerSignal?.aborted) {
					finish({
						type: "error",
						reason: "error",
						error: buildIdleTimeoutMessage(lastPartial, options, timeoutError),
					});
					return;
				}

				// Some programmatic providers resolve result() and close iteration
				// without enqueuing a terminal event. Preserve that valid stream shape.
				const result = await source.result();
				if (finished) return;
				if (result.stopReason === "error" || result.stopReason === "aborted") {
					finish({ type: "error", reason: result.stopReason, error: result });
				} else if (
					result.stopReason === "stop" ||
					result.stopReason === "length" ||
					result.stopReason === "toolUse"
				) {
					finish({ type: "done", reason: result.stopReason, message: result });
				} else {
					finish({
						type: "error",
						reason: "error",
						error: {
							...result,
							stopReason: "error",
							errorMessage: `Stream ended with non-terminal stop reason: ${result.stopReason}`,
						},
					});
				}
			}
		} catch (error) {
			const message = buildIdleTimeoutMessage(lastPartial, options, timeoutError);
			message.errorMessage = idleTripped
				? timeoutError.toString()
				: error instanceof Error
					? error.message
					: String(error);
			message.providerErrorMessage = message.errorMessage;
			finish({ type: "error", reason: "error", error: message });
		}
	})();

	return guarded;
}

/** Wrap an already-created assistant stream with event and external activity tracking. */
export function guardStreamIdle(
	source: AssistantMessageEventStream,
	options: StreamIdleGuardOptions,
): AssistantMessageEventStream {
	return guardStreamIdleWithActivity(source, options, createStreamActivity());
}

/**
 * Produce a guarded provider stream. Fetch-based APIs are observed at the raw
 * response-body boundary, so SSE comments, blank frames, and provider ping
 * events reset the timer even when their parsers intentionally discard them.
 */
export function withStreamIdleGuard<TOptions extends StreamOptions>(
	model: Model<Api>,
	options: TOptions | undefined,
	produce: (guardedOptions: TOptions | undefined) => AssistantMessageEventStream,
): AssistantMessageEventStream {
	const internalOptions = options as (TOptions & { [STREAM_IDLE_GUARDED]?: boolean }) | undefined;
	if (internalOptions?.[STREAM_IDLE_GUARDED]) return produce(options);

	const idleTimeoutMs = resolveStreamIdleTimeoutMs(options?.idleTimeoutMs);
	if (idleTimeoutMs <= 0) return produce(options);

	const idleController = new AbortController();
	const callerSignal = options?.signal;
	const signal = callerSignal ? AbortSignal.any([callerSignal, idleController.signal]) : idleController.signal;
	const activity = createStreamActivity();
	const previousActivity = options?.onStreamActivity;
	const reportActivity = (): void => {
		activity.touch();
		previousActivity?.();
	};
	const fetch = RAW_FETCH_STREAM_APIS.has(model.api)
		? wrapFetch(options?.fetch ?? globalThis.fetch, activity)
		: options?.fetch;
	const guardedOptions = {
		...(options ?? {}),
		signal,
		...(fetch ? { fetch } : {}),
		onStreamActivity: reportActivity,
		[STREAM_IDLE_GUARDED]: true,
	} as TOptions & { [STREAM_IDLE_GUARDED]: true };
	const source = produce(guardedOptions);
	return guardStreamIdleWithActivity(
		source,
		{
			idleTimeoutMs,
			abortTransport: () =>
				idleController.abort(new StreamIdleTimeoutError(model.provider, model.id, idleTimeoutMs)),
			callerSignal,
			model,
		},
		activity,
	);
}
