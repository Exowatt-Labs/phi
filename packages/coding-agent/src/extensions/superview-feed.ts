import type { ExtensionAPI, ExtensionContext } from "../core/extensions/types.ts";
import { type SafeActivity, sanitizeSafeActivity } from "./feads-agent/presence-publisher.ts";
import { feadsSessionState } from "./feads-agent/session-state.ts";
import { isNestedSubagent } from "./subagents/index.ts";
import { getHostIdentity } from "./superview-host-identity.ts";
import { SuperviewTransport } from "./superview-transport.ts";
import { workspaceStateStore } from "./workspace-state/state.ts";

function preview(value: unknown): string | undefined {
	try {
		const text = JSON.stringify(value);
		return text.length > 240 ? `${text.slice(0, 237)}...` : text;
	} catch {
		return undefined;
	}
}

type AgentStatus = "working" | "idle" | "done" | "failed" | "aborted" | "unknown";

export default function superviewFeedExtension(pi: ExtensionAPI): void {
	// The parent-side publisher is authoritative for child rows and preserves lineage.
	if (isNestedSubagent()) return;

	let host: ReturnType<typeof getHostIdentity>;
	try {
		host = getHostIdentity();
	} catch {
		host = undefined;
	}
	let transport: SuperviewTransport | undefined;
	let lastStatus: AgentStatus = "idle";
	let sessionId = "unknown";
	let startedAt = 0;
	let turns = 0;
	let input = 0;
	let output = 0;
	let costUsd = 0;
	let activity: { tool?: string; argsPreview?: string } = {};
	let heartbeat: ReturnType<typeof setInterval> | undefined;
	let model: string | undefined;

	const disposeSessionResources = (): void => {
		if (heartbeat) {
			clearInterval(heartbeat);
			heartbeat = undefined;
		}
		transport?.dispose();
		transport = undefined;
	};

	const agent = (ctx: ExtensionContext, status: AgentStatus, safeActivity?: SafeActivity) => ({
		agentKey: sessionId,
		runId: process.env.PI_SUBAGENT_ID,
		handle: process.env.PI_SUBAGENT_HANDLE,
		displayName: ctx.sessionManager.getSessionName() ?? process.env.PI_SUBAGENT_NAME ?? "main",
		kind: process.env.PI_SUBAGENT_ID ? "subagent" : "main",
		pid: process.pid,
		parentAgentKey: undefined,
		sessionId,
		model,
		status,
		activity,
		...(safeActivity ? { safeActivity } : {}),
		turns,
		tokens: { input, output },
		costUsd,
		ctxPct: (() => {
			const usage = ctx.getContextUsage();
			return usage?.tokens && usage.contextWindow ? (usage.tokens / usage.contextWindow) * 100 : 0;
		})(),
		// workspace-state contract v1: the agent's own end state and the decision it is waiting
		// on, camelCase per Forca's TS types. Both are absent while no record applies — the store
		// is cleared at agent_start — so a consumer reads presence as "this is current".
		...(() => {
			const record = workspaceStateStore.current;
			if (!record) return {};
			return { endState: record.end_state, ...(record.question ? { question: record.question } : {}) };
		})(),
		cwd: ctx.cwd,
		...(host ? { host } : {}),
		startedAt,
		lastSeenAt: Date.now(),
		source: "socket",
	});
	const publish = (ctx: ExtensionContext, event: string, status: AgentStatus, safeActivity?: SafeActivity) => {
		lastStatus = status;
		transport?.publish({ v: 1, event, ts: Date.now(), agent: agent(ctx, status, safeActivity) });
	};

	pi.on("session_start", (event, ctx) => {
		disposeSessionResources();
		sessionId = ctx.sessionManager.getSessionId();
		feadsSessionState.ensureSession(sessionId, event);
		startedAt = Date.now();
		model = ctx.model?.id;
		transport = new SuperviewTransport({ parentSessionId: sessionId });
		publish(ctx, "agent_register", "idle", "starting");
		heartbeat = setInterval(
			() => transport?.publish({ v: 1, event: "heartbeat", ts: Date.now(), agents: [sessionId] }),
			30_000,
		);
	});
	pi.on("agent_start", (_event, ctx) => publish(ctx, "subagent_update", "working", "thinking"));
	pi.on("agent_settled", (_event, ctx) => publish(ctx, "subagent_update", "idle"));
	pi.on("tool_execution_start", (event, ctx) => {
		activity = { tool: event.toolName, argsPreview: preview(event.args) };
		publish(
			ctx,
			"subagent_update",
			"working",
			sanitizeSafeActivity({ kind: "tool", name: event.toolName }) ?? "thinking",
		);
	});
	pi.on("tool_execution_end", (_event, ctx) => {
		activity = {};
		publish(ctx, "subagent_update", "working", "thinking");
	});
	pi.on("message_end", (event, ctx) => {
		if (event.message.role === "assistant") {
			turns++;
			input += event.message.usage.input;
			output += event.message.usage.output;
			costUsd += event.message.usage.cost.total;
			publish(ctx, "subagent_update", "working", "thinking");
		}
	});
	pi.on("model_select", (event, ctx) => {
		model = event.model.id;
		publish(ctx, "subagent_update", "idle");
	});
	// A rename must reach the feed immediately; republish with the last real status so a mid-turn auto-name can't flip a working row to idle.
	pi.on("session_info_changed", (_event, ctx) => publish(ctx, "subagent_update", lastStatus));
	pi.on("session_shutdown", (_event, ctx) => {
		publish(ctx, "agent_end", "done", "done");
		disposeSessionResources();
	});
}
