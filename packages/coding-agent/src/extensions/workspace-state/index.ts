import os from "node:os";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { contentText } from "@earendil-works/pi-ai";
import { getAgentDir } from "../../config.ts";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { SettingsManager } from "../../core/settings-manager.ts";
import { isNestedSubagent } from "../subagents/index.ts";
import { classifyHeuristic, classifyWithLlm } from "./classify.ts";
import { buildWorkspaceStateRecord } from "./record.ts";
import { registerSessionStateTool } from "./session-state-tool.ts";
import { workspaceStateStore } from "./state.ts";
import { WORKSPACE_STATE_ENTRY, type WorkspaceStateAssertion } from "./types.ts";

/**
 * How long an opt-in LLM classification may take before the emitter falls back to the
 * heuristic. `agent_settled` is awaited by the session, so an unbounded call here would
 * hold the session in "working" after the model has stopped.
 */
const CLASSIFIER_TIMEOUT_MS = 15_000;

/**
 * The workspace-state emitter — contract v1.
 *
 * Source of truth: https://dev-tools.docs.exowatt.com/proposals/workspace-state-contract/
 *
 * One record per hand-back, appended to the session at `agent_settled` and published to
 * {@link workspaceStateStore} for the in-process sinks (`superview-feed`, `feads-agent`).
 * The record is superseded at the next `agent_start`.
 */
export default function workspaceStateExtension(pi: ExtensionAPI): void {
	// A subagent's turn ending is not a hand-back to a human: nobody reads its card, and
	// letting one assert `awaiting-human` would block the parent's epic on a question the
	// human never sees. The parent session owns the record, exactly as it owns the feed row.
	if (isNestedSubagent()) return;

	let assertion: WorkspaceStateAssertion | undefined;
	let finalMessage: string | undefined;
	// The most recent assistant message. The agent loop emits its `message_end` before it
	// executes the message's tool calls, so when `session_state` runs this is the message
	// that called it. Held by reference and read at execution time, not snapshotted here: a
	// later `message_end` handler may replace the content, and the session applies that
	// replacement by mutating this object in place after every handler has returned.
	let lastAssistantMessage: AgentMessage | undefined;

	registerSessionStateTool(pi, {
		record: (value) => {
			assertion = value;
		},
		callingMessageHasText: () =>
			lastAssistantMessage?.role === "assistant" && contentText(lastAssistantMessage.content).trim().length > 0,
	});

	const newTurn = (): void => {
		assertion = undefined;
		finalMessage = undefined;
		lastAssistantMessage = undefined;
		// Supersession: the previous record stops applying the moment a turn starts.
		workspaceStateStore.clear();
	};

	pi.on("session_start", () => newTurn());
	pi.on("agent_start", () => newTurn());

	pi.on("message_end", (event) => {
		if (event.message.role !== "assistant") return;
		lastAssistantMessage = event.message;
		const text = contentText(event.message.content).trim();
		// An assistant message that is only tool calls carries no text; keep the last one
		// that actually said something, which is what the human reads as the final message.
		if (text.length > 0) finalMessage = text;
	});

	pi.on("agent_settled", async (_event, ctx: ExtensionContext) => {
		const source = assertion ? "tool" : "classifier";
		let classification = assertion ? undefined : classifyHeuristic(finalMessage);
		if (!assertion && classifierMode(ctx) === "llm" && ctx.sideQuestion) {
			const outcome = await classifyWithLlm({
				finalMessage,
				sideQuestion: ctx.sideQuestion,
				model: classifierModel(ctx),
				signal: AbortSignal.timeout(CLASSIFIER_TIMEOUT_MS),
			});
			classification = outcome.classification;
			if (outcome.error) console.warn(`[workspace-state] classifier fell back to the heuristic: ${outcome.error}`);
		}
		const record = buildWorkspaceStateRecord({
			sessionId: ctx.sessionManager.getSessionId(),
			sessionFile: ctx.sessionManager.getSessionFile(),
			cwd: ctx.cwd,
			host: os.hostname(),
			ts: Date.now(),
			source,
			assertion,
			classification,
		});
		// Appended first: the session entry is the durable, offline-recoverable copy, and a
		// throwing consumer must not be able to cost it.
		pi.appendEntry(WORKSPACE_STATE_ENTRY, record);
		workspaceStateStore.publish(record);
	});
}

/**
 * Settings are read fresh per settle so a `settings.json` edit applies without a restart,
 * matching how the subagents extension reads its watchdog config.
 */
function sessionStateSettings(ctx: ExtensionContext): { classifier?: string; model?: string } {
	try {
		return SettingsManager.create(ctx.cwd, getAgentDir()).getSessionStateSettings();
	} catch {
		return {};
	}
}

function classifierMode(ctx: ExtensionContext): string {
	return sessionStateSettings(ctx).classifier ?? "heuristic";
}

function classifierModel(ctx: ExtensionContext): string | undefined {
	return sessionStateSettings(ctx).model;
}

export const __testing = { CLASSIFIER_TIMEOUT_MS };
