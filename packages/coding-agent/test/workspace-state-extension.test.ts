import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import type { ToolDefinition } from "../src/core/extensions/types.ts";
import { classifyHeuristic, parseClassifierAnswer } from "../src/extensions/workspace-state/classify.ts";
import workspaceStateExtension from "../src/extensions/workspace-state/index.ts";
import { buildWorkspaceStateRecord } from "../src/extensions/workspace-state/record.ts";
import { workspaceStateStore } from "../src/extensions/workspace-state/state.ts";
import { WORKSPACE_STATE_ENTRY, type WorkspaceStateRecord } from "../src/extensions/workspace-state/types.ts";

type Handlers = Map<string, Array<(event: unknown, ctx: unknown) => unknown>>;

let sideQuestion: ((req: unknown) => Promise<{ answer: string; usage: undefined }>) | undefined;

const context = {
	cwd: "/tmp/project",
	sessionManager: {
		getSessionId: () => "session-main",
		getSessionFile: () => "/tmp/project/.pi/sessions/session-main.jsonl",
		getSessionName: () => undefined,
		getEntries: () => [],
	},
	model: { id: "model-1" },
	getContextUsage: () => ({ tokens: 10, contextWindow: 100 }),
	get sideQuestion() {
		return sideQuestion;
	},
} as never;

const appended: Array<{ customType: string; data: unknown }> = [];

const load = async () => {
	const runtime = createExtensionRuntime();
	// appendEntry() is a throwing stub until Runner.bindCore() replaces it with the real session
	// write, which is exactly the seam the record has to travel through in production.
	runtime.appendEntry = (customType, data) => {
		appended.push({ customType, data });
	};
	return loadExtensionFromFactory(
		workspaceStateExtension,
		process.cwd(),
		createEventBus(),
		runtime,
		"<inline:workspace-state>",
	);
};

const sessionStateTool = (extension: Awaited<ReturnType<typeof load>>) => {
	const entry = extension.tools.get("session_state");
	expect(entry).toBeDefined();
	return (entry as { definition: ToolDefinition }).definition;
};

const invoke = async (extension: Awaited<ReturnType<typeof load>>, name: string, event: unknown) => {
	for (const handler of (extension.handlers as Handlers).get(name) ?? []) await handler(event, context);
};

const assistant = (text: string) => ({
	type: "message_end",
	message: {
		role: "assistant",
		content: [{ type: "text", text }],
		usage: { input: 1, output: 1, cost: { total: 0 } },
	},
});

const sessionStateCall = (args: Record<string, unknown>) => ({
	type: "toolCall",
	id: "c-session-state",
	name: "session_state",
	arguments: args,
});

/** The message shape models produce on their own: the answer, then the call, in one response. */
const assistantWithSessionState = (text: string, args: Record<string, unknown>) => ({
	type: "message_end",
	message: {
		role: "assistant",
		content: [{ type: "text", text }, sessionStateCall(args)],
		usage: { input: 1, output: 1, cost: { total: 0 } },
	},
});

const bareSessionStateCall = (args: Record<string, unknown>) => ({
	type: "message_end",
	message: {
		role: "assistant",
		content: [sessionStateCall(args)],
		usage: { input: 1, output: 1, cost: { total: 0 } },
	},
});

type ToolResult = { content: Array<{ text: string }>; terminate?: boolean };

const record = (): WorkspaceStateRecord => {
	const entry = appended.at(-1);
	expect(entry?.customType).toBe(WORKSPACE_STATE_ENTRY);
	return entry?.data as WorkspaceStateRecord;
};

beforeEach(() => {
	appended.length = 0;
	sideQuestion = undefined;
	workspaceStateStore.clear();
	vi.stubEnv("PI_SUBAGENT_ID", undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	workspaceStateStore.clear();
});

describe("workspace-state heuristic classifier", () => {
	it("treats a final message ending in a question as awaiting-human and keeps the question verbatim", () => {
		expect(classifyHeuristic("Both migrations are ready. Should I run the destructive one now?")).toEqual({
			end_state: "awaiting-human",
			question: "Should I run the destructive one now?",
		});
	});

	it("uses the last question when the message asks several", () => {
		expect(
			classifyHeuristic("Which board should this land on? And do you want the epic closed after the merge?"),
		).toEqual({
			end_state: "awaiting-human",
			question: "And do you want the epic closed after the merge?",
		});
	});

	it("detects a direct decision request without a question mark", () => {
		const result = classifyHeuristic("The PR is green. Let me know whether to merge it or hold for review.");
		expect(result.end_state).toBe("awaiting-human");
		expect(result.question).toBe("Let me know whether to merge it or hold for review.");
	});

	it("reads a trailing bullet as the ask", () => {
		const result = classifyHeuristic("Two open points:\n\n- Rollout is ready\n- Do you want it behind a flag?");
		expect(result).toEqual({ end_state: "awaiting-human", question: "Do you want it behind a flag?" });
	});

	it("classifies a finished report as complete", () => {
		expect(classifyHeuristic("Opened PR #412 and merged it after CI went green. Board updated.")).toEqual({
			end_state: "complete",
		});
	});

	it("does not read a rhetorical mid-message question as an ask when the message ends on a statement", () => {
		expect(
			classifyHeuristic("Why did it fail? The lockfile was stale. Regenerated it and the suite passes now."),
		).toEqual({ end_state: "complete" });
	});

	it("classifies an empty final message as complete rather than guessing", () => {
		expect(classifyHeuristic(undefined)).toEqual({ end_state: "complete" });
		expect(classifyHeuristic("   ")).toEqual({ end_state: "complete" });
	});
});

describe("workspace-state llm classifier parsing", () => {
	it("accepts a well-formed answer", () => {
		expect(parseClassifierAnswer('{"end_state":"awaiting-human","question":"Ship or hold?"}')).toEqual({
			end_state: "awaiting-human",
			question: "Ship or hold?",
		});
	});

	it("drops a question that does not belong to awaiting-human", () => {
		expect(parseClassifierAnswer('{"end_state":"complete","question":"Ship or hold?"}')).toEqual({
			end_state: "complete",
		});
	});

	it("tolerates prose around the object", () => {
		expect(parseClassifierAnswer('Here you go:\n```json\n{"end_state":"mid-work","question":null}\n```')).toEqual({
			end_state: "mid-work",
		});
	});

	it("rejects an end_state outside the contract enum", () => {
		expect(parseClassifierAnswer('{"end_state":"waiting","question":null}')).toEqual({
			error: '"end_state" must be one of the contract enum values',
		});
	});

	it("rejects a non-object and an unterminated object", () => {
		expect(parseClassifierAnswer("[]")).toEqual({ error: "response did not contain a complete JSON object" });
		expect(parseClassifierAnswer('{"end_state":"complete"')).toEqual({
			error: "response did not contain a complete JSON object",
		});
	});
});

describe("workspace-state record", () => {
	it("builds the contract v1 shape with the exact field names", () => {
		const built = buildWorkspaceStateRecord({
			sessionId: "s1",
			sessionFile: "/tmp/s1.jsonl",
			cwd: "/tmp/project",
			host: "workstation",
			ts: 1_700_000_000_000,
			source: "tool",
			assertion: {
				end_state: "awaiting-human",
				question: "Merge or hold?",
				open_items: ["backfill the docs"],
				feads_epic: "forca-dmc",
			},
		});
		expect(built).toEqual({
			v: 1,
			session_id: "s1",
			session_file: "/tmp/s1.jsonl",
			cwd: "/tmp/project",
			host: "workstation",
			end_state: "awaiting-human",
			question: "Merge or hold?",
			open_items: ["backfill the docs"],
			feads: { epic: "forca-dmc" },
			source: "tool",
			ts: 1_700_000_000_000,
		});
	});

	it("omits question for every state other than awaiting-human, and omits empty optionals", () => {
		const built = buildWorkspaceStateRecord({
			sessionId: "s1",
			sessionFile: undefined,
			cwd: "/tmp",
			host: "h",
			ts: 1,
			source: "tool",
			assertion: { end_state: "complete", question: "ignored", open_items: [], feads_epic: "  " },
		});
		expect(built.question).toBeUndefined();
		expect(built).not.toHaveProperty("open_items");
		expect(built).not.toHaveProperty("feads");
		expect(built.session_file).toBe("");
	});
});

describe("workspace-state store", () => {
	it("hands out deep copies so a consumer cannot mutate what other consumers see", () => {
		const published = {
			v: 1 as const,
			session_id: "s1",
			session_file: "/tmp/s1.jsonl",
			cwd: "/tmp",
			host: "h",
			end_state: "awaiting-human" as const,
			question: "Ship?",
			open_items: ["docs"],
			feads: { epic: "forca-w8u" },
			source: "tool" as const,
			ts: 1,
		};
		const seen: Array<WorkspaceStateRecord | undefined> = [];
		const unsubscribe = workspaceStateStore.subscribe("test", (value) => seen.push(value));
		workspaceStateStore.publish(published);

		// Mutating the record the emitter still holds must not reach the store.
		published.open_items.push("leaked");
		published.feads.epic = "forca-other";
		expect(workspaceStateStore.current?.open_items).toEqual(["docs"]);
		expect(workspaceStateStore.current?.feads).toEqual({ epic: "forca-w8u" });

		// Nor must a consumer mutating its own copy reach the next reader.
		const first = workspaceStateStore.current as WorkspaceStateRecord;
		first.open_items?.push("leaked");
		(first.feads as { epic: string }).epic = "forca-other";
		expect(workspaceStateStore.current?.open_items).toEqual(["docs"]);
		expect(workspaceStateStore.current?.feads).toEqual({ epic: "forca-w8u" });
		expect(seen[0]?.open_items).toEqual(["docs"]);
		unsubscribe();
	});

	it("replaces a subscriber registered under the same key", () => {
		const first: Array<unknown> = [];
		const second: Array<unknown> = [];
		workspaceStateStore.subscribe("dup", (value) => first.push(value));
		const unsubscribe = workspaceStateStore.subscribe("dup", (value) => second.push(value));
		workspaceStateStore.clear();
		workspaceStateStore.publish({
			v: 1,
			session_id: "s1",
			session_file: "",
			cwd: "/tmp",
			host: "h",
			end_state: "complete",
			source: "classifier",
			ts: 1,
		});
		expect(first).toEqual([]);
		expect(second).toHaveLength(1);
		unsubscribe();
	});
});

describe("workspace-state extension", () => {
	it("registers the session_state tool with the contract parameter names", async () => {
		const tool = sessionStateTool(await load());
		const schema = tool.parameters as { properties: Record<string, unknown>; required?: string[] };
		expect(Object.keys(schema.properties)).toEqual(["end_state", "question", "open_items", "feads_epic"]);
		expect(schema.required).toEqual(["end_state"]);
		expect(tool.description).toContain("awaiting-human");
	});

	it("describes the contract: final text and the call in one response, which ends the turn", async () => {
		const tool = sessionStateTool(await load());
		expect(tool.description).toContain("make this the only tool call of that same response");
		expect(tool.description).toContain("it ends the turn");
		// The loop ends a batch only when every result terminates, so the contract is "sole call".
		expect(tool.description).toContain("the turn only ends when it is the sole call");
		expect(tool.description).toContain("write nothing after it");
		// The wording that made models restate their answer after the tool result is gone.
		expect(tool.description).not.toContain("text that follows your final tool call");
		expect(tool.description).not.toContain("before you write the final message");
	});

	it("ends the turn when the calling message carries the final text, so the answer is not restated", async () => {
		const extension = await load();
		const tool = sessionStateTool(extension);
		const args = { end_state: "awaiting-human", question: "Promote or hold?", feads_epic: "forca-w8u" };
		await invoke(extension, "agent_start", { type: "agent_start" });
		// The loop emits message_end for the calling message before it executes its tool calls.
		await invoke(extension, "message_end", assistantWithSessionState("Ready. Promote or hold?", args));
		const result = (await tool.execute("t1", args, undefined, undefined, context)) as ToolResult;
		expect(result.terminate).toBe(true);
		expect(result.content[0].text).toBe("Session state recorded: awaiting-human — Promote or hold?. Turn ended.");
		await invoke(extension, "agent_settled", { type: "agent_settled" });

		const emitted = record();
		expect(emitted.source).toBe("tool");
		expect(emitted.end_state).toBe("awaiting-human");
		expect(emitted.question).toBe("Promote or hold?");
		expect(emitted.feads).toEqual({ epic: "forca-w8u" });
		expect(emitted.session_id).toBe("session-main");
		expect(emitted.cwd).toBe("/tmp/project");
		expect(emitted.host).toEqual(expect.any(String));
		expect(workspaceStateStore.current?.question).toBe("Promote or hold?");
	});

	it("keeps the turn open after a bare call so the model can still write its final message", async () => {
		const extension = await load();
		const tool = sessionStateTool(extension);
		const args = { end_state: "complete" };
		await invoke(extension, "agent_start", { type: "agent_start" });
		await invoke(extension, "message_end", bareSessionStateCall(args));
		const result = (await tool.execute("t1", args, undefined, undefined, context)) as ToolResult;
		expect(result.terminate).toBeUndefined();
		expect(result.content[0].text).toBe(
			"Session state recorded: complete. This call carried no text, so the turn continues — write the final message now.",
		);
		await invoke(extension, "message_end", assistant("Landed the fix."));
		await invoke(extension, "agent_settled", { type: "agent_settled" });
		expect(record()).toMatchObject({ source: "tool", end_state: "complete" });
	});

	it("reads the calling message's finalized content, so a later message_end replacement counts", async () => {
		const extension = await load();
		const tool = sessionStateTool(extension);
		const args = { end_state: "complete" };
		await invoke(extension, "agent_start", { type: "agent_start" });
		const event = bareSessionStateCall(args);
		await invoke(extension, "message_end", event);
		// The session applies a later handler's replacement by mutating the message object in
		// place after every handler has returned; the tool must see that, not an early snapshot.
		const message = event.message as { content: unknown[] };
		message.content = [{ type: "text", text: "Done; nothing left to decide." }, sessionStateCall(args)];
		const result = (await tool.execute("t1", args, undefined, undefined, context)) as ToolResult;
		expect(result.terminate).toBe(true);
	});

	it("does not treat text from an earlier message in the turn as the final text of a bare call", async () => {
		const extension = await load();
		const tool = sessionStateTool(extension);
		const args = { end_state: "complete" };
		await invoke(extension, "agent_start", { type: "agent_start" });
		await invoke(extension, "message_end", assistant("Checking the branch first."));
		await invoke(extension, "message_end", bareSessionStateCall(args));
		const result = (await tool.execute("t1", args, undefined, undefined, context)) as ToolResult;
		expect(result.terminate).toBeUndefined();
	});

	it("keeps the turn open for awaiting-human without a question, even alongside final text", async () => {
		const extension = await load();
		const tool = sessionStateTool(extension);
		const args = { end_state: "awaiting-human" };
		await invoke(extension, "agent_start", { type: "agent_start" });
		await invoke(extension, "message_end", assistantWithSessionState("Which one?", args));
		const result = (await tool.execute("t1", args, undefined, undefined, context)) as ToolResult;
		expect(result.terminate).toBeUndefined();
		expect(result.content[0].text).toContain("no question given");
	});

	it("falls back to the classifier when the tool was not called", async () => {
		const extension = await load();
		await invoke(extension, "agent_start", { type: "agent_start" });
		await invoke(extension, "message_end", assistant("Landed the fix. Want me to promote the build?"));
		await invoke(extension, "agent_settled", { type: "agent_settled" });
		expect(record()).toMatchObject({
			source: "classifier",
			end_state: "awaiting-human",
			question: "Want me to promote the build?",
		});
	});

	it("ignores tool-only assistant messages when picking the final message", async () => {
		const extension = await load();
		await invoke(extension, "agent_start", { type: "agent_start" });
		await invoke(extension, "message_end", assistant("Should I delete the stale branch?"));
		await invoke(extension, "message_end", {
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }],
				usage: { input: 1, output: 1, cost: { total: 0 } },
			},
		});
		await invoke(extension, "agent_settled", { type: "agent_settled" });
		expect(record()).toMatchObject({ end_state: "awaiting-human", question: "Should I delete the stale branch?" });
	});

	it("supersedes the previous record at agent_start so a stale question stops applying", async () => {
		const extension = await load();
		await invoke(extension, "agent_start", { type: "agent_start" });
		await invoke(extension, "message_end", assistant("Ready to merge. Go ahead?"));
		await invoke(extension, "agent_settled", { type: "agent_settled" });
		expect(workspaceStateStore.current?.end_state).toBe("awaiting-human");

		await invoke(extension, "agent_start", { type: "agent_start" });
		expect(workspaceStateStore.current).toBeUndefined();

		// The assertion is per-turn too: the next settle must not reuse the previous one.
		await invoke(extension, "message_end", assistant("Merged and the epic is closed."));
		await invoke(extension, "agent_settled", { type: "agent_settled" });
		expect(record()).toMatchObject({ source: "classifier", end_state: "complete" });
		expect(record().question).toBeUndefined();
	});

	it("uses the llm classifier when configured and falls back to the heuristic on a bad answer", async () => {
		const settings = await import("../src/core/settings-manager.ts");
		vi.spyOn(settings.SettingsManager, "create").mockReturnValue({
			getSessionStateSettings: () => ({ classifier: "llm" }),
		} as never);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

		const extension = await load();
		sideQuestion = async () => ({ answer: '{"end_state":"blocked-approval","question":null}', usage: undefined });
		await invoke(extension, "agent_start", { type: "agent_start" });
		await invoke(extension, "message_end", assistant("I cannot force-push without your approval."));
		await invoke(extension, "agent_settled", { type: "agent_settled" });
		expect(record()).toMatchObject({ source: "classifier", end_state: "blocked-approval" });

		sideQuestion = async () => ({ answer: "not json at all", usage: undefined });
		await invoke(extension, "agent_start", { type: "agent_start" });
		await invoke(extension, "message_end", assistant("All done, nothing outstanding."));
		await invoke(extension, "agent_settled", { type: "agent_settled" });
		expect(record()).toMatchObject({ source: "classifier", end_state: "complete" });
		expect(warn.mock.calls.flat().join(" ")).toContain("fell back to the heuristic");
	});

	it("is inert inside a subagent, where a turn ending is not a hand-back to a human", async () => {
		vi.stubEnv("PI_SUBAGENT_ID", "child-run");
		const extension = await load();
		expect(extension.handlers.size).toBe(0);
		expect(extension.tools.size).toBe(0);
	});
});
