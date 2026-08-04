import { SuperviewTransport } from "../superview-transport.ts";
import type { SubagentRunSnapshot } from "./types.ts";

export interface SubagentPublisherOptions {
	parentSessionId?: string;
	group?: string;
	model?: string;
	cwd: string;
}

export class SubagentStatusPublisher {
	private readonly transport: SuperviewTransport;
	private readonly options: SubagentPublisherOptions;
	private heartbeat: ReturnType<typeof setInterval> | undefined;
	private latest = new Map<string, SubagentRunSnapshot>();

	constructor(options: SubagentPublisherOptions, transport = new SuperviewTransport()) {
		this.options = options;
		this.transport = transport;
		this.heartbeat = setInterval(() => this.publishHeartbeat(), 30_000);
	}

	update(runs: SubagentRunSnapshot[]): void {
		const keys: string[] = [];
		for (const run of runs) {
			const key = run.runId ?? run.id;
			keys.push(key);
			this.latest.set(key, run);
			this.emit(run, run.endedAt !== undefined ? "subagent_end" : "subagent_update");
		}
		if (keys.length > 0) this.transport.publish({ v: 1, event: "heartbeat", ts: Date.now(), agents: keys });
	}

	complete(runs: SubagentRunSnapshot[]): void {
		for (const run of runs) this.emit(run, "subagent_end");
	}

	dispose(): void {
		if (this.heartbeat) clearInterval(this.heartbeat);
		this.heartbeat = undefined;
		this.transport.dispose();
	}

	private publishHeartbeat(): void {
		this.transport.publish({ v: 1, event: "heartbeat", ts: Date.now(), agents: [...this.latest.keys()] });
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
