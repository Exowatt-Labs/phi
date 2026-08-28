/**
 * Liveness watchdog for subagent child processes.
 *
 * A healthy child in `--mode json` emits events constantly: assistant stream
 * deltas while the model talks, tool start/update/end while tools run. Total
 * silence is therefore a strong death signal — the observed failure modes are
 * a silently dead provider stream (connection open, no bytes, no error) and a
 * hung tool process. The watchdog watches the gap since the last child event
 * and escalates: flag the run as stalled (soft), then kill it (hard), with
 * different thresholds depending on whether a tool execution is outstanding
 * (long builds are legitimately quiet; model streams are not).
 *
 * A wall-clock budget rides on the same tick: a run that exceeds its
 * `maxRuntimeMs` is killed even if it is still chatty, which caps runaway
 * cost as well as runaway time.
 *
 * The decision logic is pure (`evaluateWatchdog`) so it can be tested with a
 * fake clock; the runner owns timers, process handles, and mutation.
 */

/** Resolved watchdog thresholds, all in milliseconds. */
export interface SubagentWatchdogConfig {
	/** Master switch. When false the runner never starts the tick. */
	enabled: boolean;
	/** Soft stall flag while awaiting model output (no outstanding tool execution). */
	streamSoftMs: number;
	/** Hard kill while awaiting model output. */
	streamHardMs: number;
	/** Soft stall flag while a tool execution is outstanding. */
	toolSoftMs: number;
	/** Hard kill while a tool execution is outstanding. */
	toolHardMs: number;
	/** Wall-clock budget for the whole run. 0 disables the budget. */
	maxRuntimeMs: number;
	/** How often the runner evaluates the watchdog. */
	checkIntervalMs: number;
}

export const DEFAULT_WATCHDOG_CONFIG: SubagentWatchdogConfig = {
	enabled: true,
	streamSoftMs: 5 * 60_000,
	streamHardMs: 15 * 60_000,
	toolSoftMs: 20 * 60_000,
	toolHardMs: 60 * 60_000,
	maxRuntimeMs: 120 * 60_000,
	checkIntervalMs: 5_000,
};

/** Raw settings shape (minutes, human-edited settings.json). */
export interface SubagentsWatchdogSettings {
	watchdogEnabled?: boolean;
	stallSoftMinutes?: number;
	stallHardMinutes?: number;
	toolStallSoftMinutes?: number;
	toolStallHardMinutes?: number;
	maxRunMinutes?: number;
}

function minutesToMs(minutes: number | undefined, fallbackMs: number): number {
	if (minutes === undefined || !Number.isFinite(minutes) || minutes < 0) return fallbackMs;
	return minutes * 60_000;
}

/**
 * Resolve raw settings (minutes) into a runnable config (ms). Guarantees
 * hard >= soft so a run always gets its stalled flag before it is killed.
 */
export function resolveWatchdogConfig(settings?: SubagentsWatchdogSettings): SubagentWatchdogConfig {
	const defaults = DEFAULT_WATCHDOG_CONFIG;
	const streamSoftMs = minutesToMs(settings?.stallSoftMinutes, defaults.streamSoftMs);
	const toolSoftMs = minutesToMs(settings?.toolStallSoftMinutes, defaults.toolSoftMs);
	return {
		enabled: settings?.watchdogEnabled ?? defaults.enabled,
		streamSoftMs,
		streamHardMs: Math.max(streamSoftMs, minutesToMs(settings?.stallHardMinutes, defaults.streamHardMs)),
		toolSoftMs,
		toolHardMs: Math.max(toolSoftMs, minutesToMs(settings?.toolStallHardMinutes, defaults.toolHardMs)),
		maxRuntimeMs: minutesToMs(settings?.maxRunMinutes, defaults.maxRuntimeMs),
		checkIntervalMs: defaults.checkIntervalMs,
	};
}

/** Live inputs for one watchdog evaluation. */
export interface WatchdogState {
	startedAt: number;
	/** Timestamp of the last child event (any stdout/stderr data). Undefined = nothing yet. */
	lastEventAt?: number;
	/** Whether at least one tool execution is outstanding (started, not ended). */
	inTool: boolean;
	/** Whether the run is already flagged stalled (soft fires once per silence). */
	alreadyStalled: boolean;
	/** Wall-clock budget override for this run; undefined uses config, 0 disables. */
	maxRuntimeMs?: number;
}

export type WatchdogVerdict =
	| { kind: "ok" }
	| { kind: "soft-stall"; idleMs: number; inTool: boolean }
	| { kind: "stall-kill"; idleMs: number; inTool: boolean }
	| { kind: "budget-kill"; elapsedMs: number; budgetMs: number };

/**
 * One watchdog evaluation. Pure: no timers, no process handles, no mutation.
 *
 * Precedence: budget kill > stall kill > soft stall. The budget is checked
 * first because it holds even for a chatty run; stall verdicts only concern
 * silence.
 */
export function evaluateWatchdog(config: SubagentWatchdogConfig, state: WatchdogState, now: number): WatchdogVerdict {
	const budgetMs = state.maxRuntimeMs ?? config.maxRuntimeMs;
	if (budgetMs > 0) {
		const elapsedMs = now - state.startedAt;
		if (elapsedMs >= budgetMs) return { kind: "budget-kill", elapsedMs, budgetMs };
	}

	if (!config.enabled) return { kind: "ok" };

	const idleMs = now - (state.lastEventAt ?? state.startedAt);
	const softMs = state.inTool ? config.toolSoftMs : config.streamSoftMs;
	const hardMs = state.inTool ? config.toolHardMs : config.streamHardMs;

	if (hardMs > 0 && idleMs >= hardMs) return { kind: "stall-kill", idleMs, inTool: state.inTool };
	if (softMs > 0 && idleMs >= softMs && !state.alreadyStalled) {
		return { kind: "soft-stall", idleMs, inTool: state.inTool };
	}
	return { kind: "ok" };
}

export function formatIdleMinutes(ms: number): string {
	const minutes = ms / 60_000;
	return minutes >= 10 ? `${Math.round(minutes)}m` : `${Math.round(minutes * 10) / 10}m`;
}

/** The failure text a watchdog kill leaves on the run (read by the parent model). */
export function stallKillMessage(idleMs: number, inTool: boolean, lastActivity: string | undefined): string {
	const where = inTool
		? `while a tool execution was outstanding (last activity: ${lastActivity ?? "unknown"})`
		: "while awaiting model output";
	return (
		`Killed by the subagent stall watchdog: no child events for ${formatIdleMinutes(idleMs)} ${where}. ` +
		"The process was wedged (dead model stream or hung tool), not doing useful work — " +
		"re-launching the same task fresh is safe, and partial file edits may already exist in the working tree."
	);
}

/** The failure text a budget kill leaves on the run. */
export function budgetKillMessage(elapsedMs: number, budgetMs: number): string {
	return (
		`Killed after exceeding its ${formatIdleMinutes(budgetMs)} wall-clock run budget (ran ${formatIdleMinutes(elapsedMs)}). ` +
		"Set a larger per-task timeoutSeconds (or subagents.maxRunMinutes in settings.json) if this task legitimately needs longer. " +
		"Partial file edits may already exist in the working tree."
	);
}
