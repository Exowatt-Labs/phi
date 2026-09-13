import { Type } from "typebox";
import type { AgentToolResult, ExtensionAPI } from "../../core/extensions/types.ts";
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
};

/**
 * Register the agent-asserted end-state tool.
 *
 * The description is the whole mechanism: nothing forces the model to call this, so it has
 * to say when to call it and what the interesting case is. Modelled on `loop_control`,
 * which is the existing precedent for an agent asserting its own state rather than phi
 * inferring it.
 */
export function registerSessionStateTool(pi: ExtensionAPI, hooks: Hooks): void {
	pi.registerTool({
		name: "session_state",
		label: "Session state",
		description:
			"Record how this turn ends, when you are handing control back to the human. " +
			"Call it as your last tool call, immediately before you write the final message — never after it or " +
			"between its paragraphs, and not mid-work. Chat UIs show only the text that follows your final tool call; " +
			"anything written before it is folded away as work. " +
			"Use end_state 'awaiting-human' with `question` set to the exact decision you need whenever your final " +
			"message asks the human to decide, choose, approve, or answer something — that question is what their " +
			"workspace card and the work tracker will show, so write it as one self-contained sentence. " +
			"Use 'complete' when the work is finished and nothing is asked of them, 'mid-work' when work is still in " +
			"flight and you intend to continue, and 'blocked-approval' when you are stopped waiting for permission " +
			"you cannot grant yourself. Add `open_items` for follow-ups you flagged but did not file anywhere, and " +
			"`feads_epic` for the session's tracking epic id. Recording state changes nothing about the session; when " +
			"you do not call it, phi classifies your final message instead, which is less accurate than telling it.",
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
			// awaiting-human without a question is the one degenerate case worth naming back
			// to the model: the state is recorded, but every consumer renders an empty ask.
			const missingQuestion = endState === "awaiting-human" && question.length === 0;
			const text = missingQuestion
				? "Session state recorded: awaiting-human (no question given — call again with `question` set so the human sees what you need)."
				: `Session state recorded: ${endState}${question.length > 0 ? ` — ${question}` : ""}.`;
			return { content: [{ type: "text", text }], details: {} };
		},
	});
}
