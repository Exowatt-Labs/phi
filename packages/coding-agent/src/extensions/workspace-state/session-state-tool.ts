import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type {
	AgentToolResult,
	ExtensionAPI,
	ToolRenderContext,
	ToolRenderResultOptions,
} from "../../core/extensions/types.ts";
import { isTuiMode } from "../../core/tui-mode.ts";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import type { WorkspaceEndState, WorkspaceStateAssertion } from "./types.ts";
import { WORKSPACE_END_STATES } from "./types.ts";

const Params = Type.Object({
	end_state: Type.Union([
		Type.Literal("complete"),
		Type.Literal("awaiting-human"),
		Type.Literal("mid-work"),
		Type.Literal("blocked-approval"),
	]),
	question: Type.Optional(Type.String()),
	open_items: Type.Optional(Type.Array(Type.String())),
	feads_epic: Type.Optional(Type.String()),
});

type Hooks = {
	record(assertion: WorkspaceStateAssertion): void;
	/**
	 * Whether the assistant message that made this tool call also carried text. The extension
	 * tracks it from `message_end`, which the agent loop emits before it executes the message's
	 * tool calls.
	 */
	callingMessageHasText(): boolean;
};

/**
 * The tool description, which is the whole mechanism (see registerSessionStateTool).
 *
 * The contract it describes: the model writes its final message and makes this call in the
 * same response, and the call ends the turn (`terminate: true`). That is the shape models
 * produce on their own — prose followed by a tool call in one message — so nothing fights
 * it. The earlier wording asked for the call *before* the final message, as a bare tool
 * call; models obliged about half the time and otherwise wrote the answer, called the
 * tool, and then — told that only text after the last tool call is shown — wrote the answer
 * again, shorter. Chat UIs then folded the real answer under "Worked for …" and showed the
 * restatement.
 *
 * Two variants that differ only in who the model is told reads its final message:
 *
 * - default (`tuiMode` false): embedders whose chat UI surfaces `question` on a card
 *   (P3 Code).
 * - `PI_TUI_MODE`: the human reads phi's own terminal, where the tool row is collapsed, so
 *   `question` is metadata and the final text must carry the ask itself. Without this, a
 *   model reads "that question is what their workspace card will show" as permission to put
 *   the ask in the argument and end the turn on a throwaway line.
 */
export function sessionStateDescription(tuiMode: boolean): string {
	const ordering =
		"Write the final message, then make this the only tool call of that same response: it ends the turn, so " +
		"write nothing after it and never call it mid-work. The final message stays ordinary text — this call " +
		"carries only the state. Do not batch other tool calls with it; the turn only ends when it is the sole call. " +
		"Called on its own, with no text in the same response, it does not end the turn; write the final message " +
		"next. ";
	const surface = tuiMode
		? "The human reads your final text in the terminal; `question` is metadata for the sidebar and the work " +
			"tracker and is never shown to them in the transcript, so the final message itself must carry the full " +
			"ask — what to do, where, and how to reply. "
		: "";
	const question = tuiMode
		? "Use end_state 'awaiting-human' with `question` set to the exact decision you need whenever your final " +
			"message asks the human to decide, choose, approve, or answer something — write it as one " +
			"self-contained sentence that repeats the ask from your final message, never one that replaces it. "
		: "Use end_state 'awaiting-human' with `question` set to the exact decision you need whenever your final " +
			"message asks the human to decide, choose, approve, or answer something — that question is what their " +
			"workspace card and the work tracker will show, so write it as one self-contained sentence. ";
	return (
		"Record how this turn ends, when you are handing control back to the human. " +
		ordering +
		surface +
		question +
		"Use 'complete' when the work is finished and nothing is asked of them, 'mid-work' when you hand back " +
		"while background work you launched (subagents, watchers) is still running and will report back, and " +
		"'blocked-approval' when you are stopped waiting for permission you cannot grant yourself. Add " +
		"`open_items` for follow-ups you flagged but did not file anywhere, and `feads_epic` for the session's " +
		"tracking epic id. Beyond ending the turn, recording state changes nothing about the session; when you " +
		"do not call it, phi classifies your final message instead, which is less accurate than telling it."
	);
}

/**
 * Terminal rendering for the tool result, registered only under `PI_TUI_MODE`.
 *
 * The default fallback renderer honors `toolDisplay`, and under `minimal` that is a single
 * `N lines, ctrl+o to expand` header — which is exactly how an awaiting-human question
 * disappears. Here the question is the one thing that must never collapse, so it is printed
 * regardless of `expanded` and `display`; every other state stays a quiet one-liner.
 */
export function renderSessionStateResult(
	result: AgentToolResult<unknown>,
	options: ToolRenderResultOptions,
	theme: Theme,
	context: ToolRenderContext,
): Text {
	const text = result.content
		.map((c) => (c.type === "text" ? c.text : ""))
		.join("\n")
		.trim();
	if (context.isError) return new Text(theme.fg("error", text || "session_state failed"), 0, 0);
	const args = (context.args ?? {}) as { end_state?: unknown; question?: unknown };
	const endState = typeof args.end_state === "string" ? args.end_state : undefined;
	const question = typeof args.question === "string" ? args.question.trim() : "";
	if (endState === "awaiting-human") {
		const ask = question.length > 0 ? question : "(no question given)";
		return new Text(theme.fg("warning", `Waiting on you: ${ask}`), 0, 0);
	}
	if (options.expanded) return new Text(theme.fg("toolOutput", text), 0, 0);
	return new Text(theme.fg("muted", `session state: ${endState ?? text}`), 0, 0);
}

/**
 * Register the agent-asserted end-state tool.
 *
 * The description is most of the mechanism: nothing forces the model to call this, so it has
 * to say when to call it and what the interesting case is. Modelled on `loop_control`,
 * which is the existing precedent for an agent asserting its own state rather than phi
 * inferring it.
 *
 * The rest is `terminate`: when the calling message carries text, that text is the final
 * message and the turn ends on this call — no follow-up model call, so no second, shorter
 * answer for a chat UI to show in place of the real one. A bare call (no text in the same
 * message) keeps the loop running so the model can still write its final message; the
 * result text tells it to.
 *
 * `terminate` is a per-result hint and the loop honours it only when every result in the
 * batch sets it (`shouldTerminateToolBatch` in packages/agent). So the contract asks for
 * `session_state` as the *sole* call of the final response; batched with another tool it
 * degrades to the pre-terminate behaviour (the loop continues and the model writes another
 * message), never to anything worse.
 */
export function registerSessionStateTool(pi: ExtensionAPI, hooks: Hooks): void {
	const tuiMode = isTuiMode();
	pi.registerTool({
		name: "session_state",
		label: "Session state",
		description: sessionStateDescription(tuiMode),
		parameters: Params,
		async execute(_id, params): Promise<AgentToolResult<unknown>> {
			const endState = params.end_state as WorkspaceEndState;
			if (!WORKSPACE_END_STATES.includes(endState)) {
				return {
					content: [
						{
							type: "text",
							text: `Invalid session_state payload: end_state must be one of ${WORKSPACE_END_STATES.join(", ")}.`,
						},
					],
					details: {},
				};
			}
			const question = typeof params.question === "string" ? params.question.trim() : "";
			const openItems = Array.isArray(params.open_items)
				? params.open_items.filter((item): item is string => typeof item === "string")
				: undefined;
			const epic = typeof params.feads_epic === "string" ? params.feads_epic.trim() : "";
			hooks.record({
				end_state: endState,
				...(question.length > 0 ? { question } : {}),
				...(openItems && openItems.length > 0 ? { open_items: openItems } : {}),
				...(epic.length > 0 ? { feads_epic: epic } : {}),
			});
			const recorded = `Session state recorded: ${endState}${question.length > 0 ? ` — ${question}` : ""}.`;
			// awaiting-human without a question is the one degenerate case worth naming back
			// to the model: the state is recorded, but every consumer renders an empty ask.
			// It keeps the turn open so the model can call again with the question.
			if (endState === "awaiting-human" && question.length === 0) {
				return {
					content: [
						{
							type: "text",
							text: "Session state recorded: awaiting-human (no question given — call again with `question` set so the human sees what you need).",
						},
					],
					details: {},
				};
			}
			if (hooks.callingMessageHasText()) {
				return { content: [{ type: "text", text: `${recorded} Turn ended.` }], details: {}, terminate: true };
			}
			return {
				content: [
					{
						type: "text",
						text: `${recorded} This call carried no text, so the turn continues — write the final message now.`,
					},
				],
				details: {},
			};
		},
		// Only in terminal mode: embedders render tool rows themselves, and the default TUI
		// fallback is what everyone had before this flag existed.
		...(tuiMode ? { renderResult: renderSessionStateResult } : {}),
	});
}
