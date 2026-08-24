import { phaseForStatus, type SafeActivity, sanitizeSafeActivity } from "../feads-agent/presence-publisher.ts";
import { feadsSessionState } from "../feads-agent/session-state.ts";
import { SuperviewTransport } from "../superview-transport.ts";
import type { SubagentRunSnapshot } from "./types.ts";

export interface SubagentPublisherOptions {
	parentSessionId?: string;
	group?: string;
	model?: string;
	cwd: string;
}

function safeActivityForRun(
	run: SubagentRunSnapshot,
	status: "working" | "idle" | "done" | "failed" | "aborted" | "unknown",
): SafeActivity | undefined {
	const latest = run.timeline.at(-1);
	if (latest?.kind === "tool" && run.activity === latest.detail) {
		return sanitizeSafeActivity({ kind: "tool", name: latest.name });
	}
	return sanitizeSafeActivity(run.activity) ?? phaseForStatus(status);
}

export class SubagentStatusPublisher {
	private readonly transport: SuperviewTransport;
	private readonly options: SubagentPublisherOptions;
	private heartbeat: ReturnType<typeof setInterval> | undefined;
	private latest = new Map<string, SubagentRunSnapshot>();
	private emitted = new Map<string, { fingerprint: string; event: "subagent_update" | "subagent_end" }>();

	constructor(options: SubagentPublisherOptions, transport?: SuperviewTransport) {
		this.options = options;
		feadsSessionState.ensureSession(options.parentSessionId ?? "unknown");
		this.transport = transport ?? new SuperviewTransport({ parentSessionId: options.parentSessionId });
		this.heartbeat = setInterval(() => this.publishHeartbeat(), 30_000);
	}

	update(runs: SubagentRunSnapshot[]): void {
		const keys: string[] = [];
		for (const run of runs) {
			const key = run.runId ?? run.id;
			keys.push(key);
			this.latest.set(key, run);
			this.emitIfChanged(run, run.endedAt !== undefined ? "subagent_end" : "subagent_update");
		}
		if (keys.length > 0) this.transport.publish({ v: 1, event: "heartbeat", ts: Date.now(), agents: keys });
	}

	complete(runs: SubagentRunSnapshot[]): void {
		for (const run of runs) {
			this.latest.set(run.runId ?? run.id, run);
			this.emitIfChanged(run, "subagent_end");
		}
	}

	dispose(): void {
		if (this.heartbeat) clearInterval(this.heartbeat);
		this.heartbeat = undefined;
		this.transport.dispose();
	}

	private publishHeartbeat(): void {
		this.transport.publish({ v: 1, event: "heartbeat", ts: Date.now(), agents: [...this.latest.keys()] });
	}

	private emitIfChanged(run: SubagentRunSnapshot, event: "subagent_update" | "subagent_end"): void {
		const key = run.runId ?? run.id;
		const fingerprint = JSON.stringify(run);
		const previous = this.emitted.get(key);
		if (previous?.fingerprint === fingerprint && previous.event === event) return;
		this.emitted.set(key, { fingerprint, event });
		this.emit(run, event);
	}

	private emit(run: SubagentRunSnapshot, event: "subagent_update" | "subagent_end"): void {
		const status =
			run.status === "running"
				? "working"
				: run.status === "pending"
					? "working"
					: run.status === "done"
						? "done"
						: run.status === "failed"
							? "failed"
							: run.status === "aborted"
								? "aborted"
								: "unknown";
		const usage = run.usage;
		const safeActivity = safeActivityForRun(run, status);
		this.transport.publish({
			v: 1,
			event,
			ts: Date.now(),
			agent: {
				agentKey: run.handle ?? run.runId ?? run.id,
				runId: run.runId,
				handle: run.handle ?? run.id,
				displayName: run.name,
				kind: "subagent",
				pid: run.pid,
				parentAgentKey: this.options.parentSessionId,
				parentSessionId: this.options.parentSessionId,
				group: this.options.group,
				sessionId: undefined,
				model: run.model ?? this.options.model,
				status,
				activity: { tool: run.activity },
				...(safeActivity ? { safeActivity } : {}),
				turns: usage.turns,
				tokens: { input: usage.input, output: usage.output },
				costUsd: usage.cost,
				ctxPct: run.contextWindow ? (usage.contextTokens / run.contextWindow) * 100 : 0,
				cwd: run.cwd ?? this.options.cwd,
				startedAt: run.startedAt,
				endedAt: run.endedAt,
				lastSeenAt: Date.now(),
				source: "socket",
			},
		});
	}
}
