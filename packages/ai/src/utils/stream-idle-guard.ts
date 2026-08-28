/**
 * Idle guard for assistant event streams.
 *
 * A provider stream can die silently: the connection stays open, no bytes
 * arrive, and no error is ever thrown. Nothing pushes an event, so consumers
 * of {@link AssistantMessageEventStream.result} await forever — observed in
 * the field as multi-hour wedges of otherwise healthy agent processes.
 *
 * The guard wraps a source stream and watches the gap between events (the
 * window before the first event counts too). When the gap exceeds
 * `idleTimeoutMs` it aborts the underlying transport via `abortTransport`
 * and converts the silence into a **retryable** final error event — the
 * "timed out" wording is matched by `RETRYABLE_PROVIDER_ERROR_PATTERN` in
 * `retry.ts`, so the standard retry machinery restarts the request instead
 * of the caller hanging.
 *
 * Aborts requested by the caller stay terminal: when the caller's own signal
 * aborted, terminal events pass through unchanged (`stopReason: "aborted"`),
 * and the guard never rewrites them.
 */

import type { AssistantMessage, Model } from "../types.ts";
import { AssistantMessageEventStream } from "./event-stream.ts";

/** Default gap between stream events before the request is considered dead. */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000;

/** How long after an idle abort the source gets to surface its own terminal event. */
const DEFAULT_SETTLE_GRACE_MS = 10_000;

let defaultIdleTimeoutMs = DEFAULT_STREAM_IDLE_TIMEOUT_MS;

/**
 * Set the process-wide default idle timeout (ms). `undefined` restores the
 * built-in default; `0` (or a negative value) disables the guard by default.
 * Mirrors the `setDefaultStreamFn` pattern: hosts apply their settings once,
 * per-call `StreamOptions.idleTimeoutMs` still wins.
 */
export function setDefaultStreamIdleTimeoutMs(ms: number | undefined): void {
	defaultIdleTimeoutMs = ms === undefined ? DEFAULT_STREAM_IDLE_TIMEOUT_MS : ms;
}

export function getDefaultStreamIdleTimeoutMs(): number {
	return defaultIdleTimeoutMs;
}

/** Resolve the effective timeout for a call: per-call option, else process default. `0` = disabled. */
export function resolveStreamIdleTimeoutMs(optionMs: number | undefined): number {
	const ms = optionMs ?? defaultIdleTimeoutMs;
	return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

export interface StreamIdleGuardOptions {
	/** Gap between events (ms) before the stream is declared dead. Must be > 0. */
	idleTimeoutMs: number;
	/** Abort the underlying transport (the guard's own controller, not the caller's). */
	abortTransport: () => void;
	/** The caller's own signal. Aborts originating here pass through untouched. */
	callerSignal?: AbortSignal;
	/** Model the request targeted, for error text. */
	model?: Model<any>;
	/** Grace period (ms) after an idle abort before the guard synthesizes the terminal event itself. */
	settleGraceMs?: number;
}

function buildIdleTimeoutMessage(
	base: AssistantMessage | undefined,
	options: StreamIdleGuardOptions,
): AssistantMessage {
	const seconds = Math.round(options.idleTimeoutMs / 1000);
	const errorMessage =
		`Stream idle timeout: no stream events received for ${seconds}s — ` +
		`the request timed out and was aborted (the connection was silently dead, not slow)`;
	const skeleton: AssistantMessage = base
		? { ...base, content: base.content ?? [] }
		: {
				role: "assistant",
				content: [],
				api: (options.model?.api ?? "openai-completions") as AssistantMessage["api"],
				provider: (options.model?.provider ?? "unknown") as AssistantMessage["provider"],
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
	skeleton.errorMessage = errorMessage;
	return skeleton;
}

/**
 * Wrap `source` in an idle watchdog. Returns a stream that forwards every
 * event and terminates with a retryable error when the source goes silent
 * for longer than `idleTimeoutMs`.
 */
export function guardStreamIdle(
	source: AssistantMessageEventStream,
	options: StreamIdleGuardOptions,
): AssistantMessageEventStream {
	const guarded = new AssistantMessageEventStream();
	const settleGraceMs = options.settleGraceMs ?? DEFAULT_SETTLE_GRACE_MS;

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

	const finish = (event: Parameters<AssistantMessageEventStream["push"]>[0]): void => {
		if (finished) return;
		finished = true;
		clearTimers();
		guarded.push(event);
		guarded.end();
	};

	const onIdleTimeout = (): void => {
		if (finished) return;
		idleTripped = true;
		try {
			options.abortTransport();
		} catch {
			// Aborting a dead transport must never take the guard down with it.
		}
		// Give the source a bounded window to observe the abort and surface its
		// own terminal event (which we rewrite below). If it never does — a
		// transport wedged beyond even abort delivery — synthesize the terminal
		// event ourselves and abandon the source.
		settleTimer = setTimeout(() => {
			finish({ type: "error", reason: "error", error: buildIdleTimeoutMessage(lastPartial, options) });
		}, settleGraceMs);
		settleTimer.unref?.();
	};

	const armIdleTimer = (): void => {
		if (finished || idleTripped) return;
		if (idleTimer !== undefined) clearTimeout(idleTimer);
		idleTimer = setTimeout(onIdleTimeout, options.idleTimeoutMs);
		idleTimer.unref?.();
	};

	// The window before the first event counts: a request that never produces
	// anything is exactly the wedge this guard exists for.
	armIdleTimer();

	void (async () => {
		try {
			for await (const event of source) {
				if (finished) return; // Settled synthetically; abandon the source.
				if ("partial" in event && event.partial) lastPartial = event.partial;

				if (event.type === "error" || event.type === "done") {
					// Terminal. An abort terminal caused by the guard's own idle abort
					// (not the caller's) is rewritten into a retryable error; genuine
					// caller aborts and real completions pass through untouched.
					if (
						idleTripped &&
						!options.callerSignal?.aborted &&
						event.type === "error" &&
						event.error.stopReason === "aborted"
					) {
						finish({ type: "error", reason: "error", error: buildIdleTimeoutMessage(event.error, options) });
					} else {
						finish(event);
					}
					return;
				}

				armIdleTimer();
				guarded.push(event);
			}
			// Source iteration ended without a terminal event (defensive: adapters
			// always push done/error, but never leave the consumer hanging).
			if (!finished) {
				if (idleTripped && !options.callerSignal?.aborted) {
					finish({ type: "error", reason: "error", error: buildIdleTimeoutMessage(lastPartial, options) });
				} else {
					finished = true;
					clearTimers();
					guarded.end();
				}
			}
		} catch (error) {
			// Iteration itself blew up (source misbehaving). Surface it as an error
			// event rather than an unhandled rejection.
			const message = buildIdleTimeoutMessage(lastPartial, options);
			message.errorMessage = error instanceof Error ? error.message : String(error);
			finish({ type: "error", reason: "error", error: message });
		}
	})();

	return guarded;
}
