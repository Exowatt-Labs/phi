import { isStepInterruptedAssistantMessage, STEP_INTERRUPTED_MESSAGE } from "@earendil-works/pi-ai";

/**
 * Text that starts the result of a tool call cut off by a step interrupt; the tool's own output
 * follows after a blank line. Also the `errorMessage` of an assistant message cut off by one.
 * Defined in pi-ai, whose provider transforms replay such a message's text.
 */
export { STEP_INTERRUPTED_MESSAGE };

/**
 * The abort reason a step interrupt puts on the step signal: an error named "AbortError" (the
 * name a run abort's reason has) whose message is `STEP_INTERRUPTED_MESSAGE`.
 */
export function createStepInterruptReason(): Error {
	const reason = new Error(STEP_INTERRUPTED_MESSAGE);
	reason.name = "AbortError";
	return reason;
}

/**
 * Whether an abort signal's reason comes from a step interrupt (`Agent.interruptStep()`), not a
 * run abort. Tools use it on `signal.reason` to keep work that should survive Send now.
 */
export function isStepInterruptReason(reason: unknown): boolean {
	return reason instanceof Error && reason.name === "AbortError" && reason.message === STEP_INTERRUPTED_MESSAGE;
}

/**
 * phi: interrupt the current step of an agent loop without ending its run. A step is one assistant
 * stream plus the tool batch it requested. Pass one controller per run as
 * `AgentLoopConfig.stepInterrupt`; `Agent.interruptStep()` drives it.
 *
 * `interrupt()` during a step aborts only that step's signal: the stream ends cut off, or every
 * tool call of the batch gets a result (running calls see the abort, calls that had not started do
 * not run). Between steps it is held as a request. Either way the loop's next steering poll asks
 * for every queued message (`getSteeringMessages({ all: true })`) and the run goes on with them as
 * the next user messages. A request that lands before the next stream is dispatched goes into that
 * request instead of aborting an empty step.
 *
 * A run abort (the run signal) still ends the run exactly as before.
 */
export class StepInterruptController {
	private requestedFlag = false;
	private closed = false;
	private undeliveredFlag = false;
	private step: AbortController | undefined;
	private unlinkStep: (() => void) | undefined;

	/** Whether an interrupt is waiting for a steering poll to deliver its messages. */
	get requested(): boolean {
		return this.requestedFlag;
	}

	/**
	 * After `close()`: an interrupt was requested but the run ended before a steering poll delivered
	 * it, because a provider error (or a run abort) ended the run. Its steering is still queued.
	 */
	get undelivered(): boolean {
		return this.undeliveredFlag;
	}

	/**
	 * Abort the current step, or hold the request until the next steering poll. Returns false once
	 * the run has ended (`close()`); the call then has no effect.
	 */
	interrupt(): boolean {
		if (this.closed) return false;
		this.requestedFlag = true;
		// An AbortError like a run abort's, so providers and tools treat it the same; tools that
		// need to tell the two apart (a blocking subagent that should keep running) check
		// `isStepInterruptReason(signal.reason)`.
		this.step?.abort(createStepInterruptReason());
		return true;
	}

	/** Loop: consume a pending request. Returns whether one was pending. */
	takeRequest(): boolean {
		const requested = this.requestedFlag;
		this.requestedFlag = false;
		return requested;
	}

	/**
	 * Loop: start a step and return its signal, linked to the run signal. A run abort aborts the
	 * step; a step interrupt never aborts the run.
	 */
	beginStep(runSignal: AbortSignal | undefined): AbortSignal {
		this.endStep();
		const step = new AbortController();
		this.step = step;
		if (runSignal?.aborted) {
			step.abort(runSignal.reason);
		} else if (runSignal) {
			const onRunAbort = () => step.abort(runSignal.reason);
			runSignal.addEventListener("abort", onRunAbort, { once: true });
			this.unlinkStep = () => runSignal.removeEventListener("abort", onRunAbort);
		}
		return step.signal;
	}

	/** Loop: the step's stream and tool batch are done. Later interrupts are held as requests. */
	endStep(): void {
		this.unlinkStep?.();
		this.unlinkStep = undefined;
		this.step = undefined;
	}

	/**
	 * Loop: end the run unless a request is pending. Returns false, leaving the controller open,
	 * when the pending request still has to be delivered.
	 */
	tryClose(): boolean {
		if (this.requestedFlag) return false;
		this.close();
		return true;
	}

	/** Loop or host: the run is over. Later `interrupt()` calls return false. */
	close(): void {
		this.endStep();
		if (!this.closed) this.undeliveredFlag = this.requestedFlag;
		this.closed = true;
		this.requestedFlag = false;
	}
}

/**
 * Whether an assistant message was cut off by a step interrupt (`Agent.interruptStep()`), not by a
 * run abort. Both have stop reason "aborted"; only a step interrupt sets `STEP_INTERRUPTED_MESSAGE`
 * as the error message, and the run goes on after it.
 */
export function isStepInterrupt(message: { stopReason?: unknown; errorMessage?: unknown } | undefined): boolean {
	return isStepInterruptedAssistantMessage(message);
}

/**
 * Whether a tool result is one a step interrupt produced: an error whose first text block is
 * `STEP_INTERRUPTED_MESSAGE`, alone or followed by a blank line and the call's own output.
 */
export function isStepInterruptedToolResult(result: { isError?: unknown; content?: unknown } | undefined): boolean {
	if (result?.isError !== true || !Array.isArray(result.content)) return false;
	const first: unknown = result.content[0];
	if (!first || typeof first !== "object") return false;
	const { type, text } = first as { type?: unknown; text?: unknown };
	return (
		type === "text" &&
		typeof text === "string" &&
		(text === STEP_INTERRUPTED_MESSAGE || text.startsWith(`${STEP_INTERRUPTED_MESSAGE}\n\n`))
	);
}
