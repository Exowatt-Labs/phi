import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import { normalizeBuildSystemPromptOptions } from "../src/core/system-prompt.ts";
import noOptmemExtension, {
	__testing,
	isOptmemPath,
	isOptmemShellCommand,
	NO_OPTMEM_ENTRY,
	NO_OPTMEM_ENV,
	OPTMEM_WRITE_TOOLS,
	optmemStoreRoots,
} from "../src/extensions/no-optmem/index.ts";
import { threadEnv } from "../src/extensions/overseer/manager.ts";
import { cleanChildEnv, filterThreadEnv } from "../src/remote/hub/spawn.ts";

type Entry = { type: string; customType?: string; data?: unknown };

const saved = { ...process.env };
let work: string;

beforeEach(() => {
	work = mkdtempSync(join(tmpdir(), "no-optmem-"));
	delete process.env[NO_OPTMEM_ENV];
	delete process.env.OPTMEM_DIR;
	delete process.env.MEMORY_DIR;
	__testing.setInheritedAtLaunch(false);
});

afterEach(() => {
	vi.restoreAllMocks();
	for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
	Object.assign(process.env, saved);
	__testing.setInheritedAtLaunch(false);
	rmSync(work, { recursive: true, force: true });
});

async function setup(options: { entries?: Entry[]; tools?: string[]; hasUI?: boolean } = {}) {
	const entries: Entry[] = [...(options.entries ?? [])];
	const runtime = createExtensionRuntime();
	runtime.appendEntry = (customType: string, data?: unknown) => {
		entries.push({ type: "custom", customType, data });
	};
	runtime.getAllTools = () =>
		(options.tools ?? ["read", "bash", "memo_note", "memo_recall"]).map((name) => ({ name }) as never);
	const extension = await loadExtensionFromFactory(
		noOptmemExtension,
		process.cwd(),
		createEventBus(),
		runtime,
		"<inline:no-optmem>",
	);
	const statuses = new Map<string, string | undefined>();
	const notify = vi.fn();
	const ctx = {
		cwd: work,
		hasUI: options.hasUI ?? true,
		ui: { notify, setStatus: (key: string, text: string | undefined) => statuses.set(key, text) },
		sessionManager: { getEntries: () => entries, getSessionId: () => "s" },
	} as never;
	const handlers = extension.handlers as Map<string, Array<(event: unknown, ctx: unknown) => unknown>>;
	const emit = async (name: string, event: unknown) => {
		const results = [];
		for (const handler of handlers.get(name) ?? []) results.push(await handler(event, ctx));
		return results;
	};
	const toolCall = async (toolName: string, input: Record<string, unknown>) =>
		(await emit("tool_call", { type: "tool_call", toolCallId: "t", toolName, input }))[0] as
			| { block?: boolean; reason?: string }
			| undefined;
	const command = extension.commands.get("no-optmem");
	if (!command) throw new Error("no /no-optmem command");
	const run = () => command.handler("", ctx);
	return { entries, statuses, notify, emit, toolCall, command, run, ctx };
}

const markers = (entries: Entry[]) => entries.filter((e) => e.type === "custom" && e.customType === NO_OPTMEM_ENTRY);

describe("/no-optmem", () => {
	it("takes no arguments and does nothing until invoked", async () => {
		const { command, toolCall, emit, entries } = await setup();
		expect(command.acceptsArgs).toBe(false);
		await emit("session_start", { type: "session_start", reason: "startup" });
		expect(process.env[NO_OPTMEM_ENV]).toBeUndefined();
		for (const tool of OPTMEM_WRITE_TOOLS) expect(await toolCall(tool, { text: "x" })).toBeUndefined();
		expect(await toolCall("bash", { command: "cat ~/.optmem/memory/LOG2.txt" })).toBeUndefined();
		expect(markers(entries)).toHaveLength(0);
	});

	it("sets PHI_NO_OPTMEM, records the session marker once and shows the status", async () => {
		const { run, entries, statuses, notify } = await setup();
		await run();
		expect(process.env[NO_OPTMEM_ENV]).toBe("1");
		expect(markers(entries)).toHaveLength(1);
		expect(statuses.get("no-optmem")).toBe("OptMem read-only");
		expect(notify.mock.calls[0]?.[0]).toMatch(/read-only for this session/);
		await run();
		expect(markers(entries)).toHaveLength(1);
		expect(notify.mock.calls[1]?.[0]).toMatch(/already read-only/);
	});

	it("blocks the OptMem write tools and keeps the read tools", async () => {
		const { run, toolCall } = await setup();
		await run();
		for (const tool of ["memo_note", "memo_nap", "memo_forget", "memo_delete"]) {
			expect(await toolCall(tool, {})).toEqual({ block: true, reason: __testing.BLOCK_REASON });
		}
		for (const tool of ["memo_recall", "memo_zoom", "memo_wake", "read"])
			expect(await toolCall(tool, {})).toBeUndefined();
		expect(await toolCall("read", { path: join(homedir(), ".optmem", "memory", "LOG2.txt") })).toBeUndefined();
	});

	it("blocks write and edit into the store, wherever the path points from", async () => {
		const store = join(work, "store");
		mkdirSync(store);
		process.env.OPTMEM_DIR = store;
		const { run, toolCall } = await setup();
		await run();
		const blocked = [
			"~/.optmem/memory/LOG2.txt",
			join(homedir(), ".optmem", "backups", "x.tgz"),
			"@~/.optmem/memory/config",
			join(store, "LOG2.txt"),
			"store/TREE2/2",
			"./store",
		];
		for (const path of blocked) {
			expect((await toolCall("write", { path, content: "x" }))?.block, path).toBe(true);
			expect((await toolCall("edit", { path, edits: [] }))?.block, path).toBe(true);
		}
		for (const path of ["notes.md", "~/.optmemx/a", join(work, "storey", "a")]) {
			expect(await toolCall("write", { path, content: "x" }), path).toBeUndefined();
		}
	});

	it("follows symlinks into the store", async () => {
		const store = join(work, "store");
		mkdirSync(store);
		symlinkSync(store, join(work, "link"));
		process.env.OPTMEM_DIR = store;
		expect(isOptmemPath("link/LOG2.txt", work)).toBe(true);
		expect(isOptmemPath("link/new-file", work)).toBe(true);
		expect(isOptmemPath("link", work)).toBe(true);
		expect(isOptmemPath("other/file", work)).toBe(false);
	});

	it("blocks shell commands that touch the store or run memo write commands", async () => {
		process.env.OPTMEM_DIR = join(work, "store");
		const { run, toolCall } = await setup();
		await run();
		const blocked = [
			"echo hi >> ~/.optmem/memory/LOG2.txt",
			"cat ~/.optmem/memory/LOG2.txt",
			"rm -rf $HOME/.optmem",
			'printf x > "$OPTMEM_DIR/LOG2.txt"',
			`cp a ${join(work, "store")}/x`,
			'memo note "did a thing"',
			"cd /tmp && /opt/OptMem/memo nap 0-1 summary",
			"python3 x.py | memo import /tmp/lines",
		];
		for (const command of blocked) expect((await toolCall("bash", { command }))?.block, command).toBe(true);
		expect((await toolCall("powershell", { command: "Get-Content ~/.optmem/memory/LOG2.txt" }))?.block).toBe(true);
		for (const command of ["git status", "memo_recall is a tool", "echo memorandum note", "ls ~/.pi/agent/memory"]) {
			expect(await toolCall("bash", { command }), command).toBeUndefined();
		}
	});

	it("adds the read-only section to the system prompt only while active", async () => {
		const { run, emit } = await setup();
		const event = () => {
			const systemPromptOptions = normalizeBuildSystemPromptOptions({ cwd: work });
			return {
				type: "before_agent_start",
				messageType: "user",
				prompt: "hi",
				systemPrompt: "base",
				systemPromptOptions,
			};
		};
		const idle = event();
		await emit("before_agent_start", idle);
		expect(idle.systemPromptOptions.sections.optmem_read_only).toBeUndefined();
		await run();
		const active = event();
		await emit("before_agent_start", active);
		expect(active.systemPromptOptions.sections.optmem_read_only).toContain(
			"memo_note, memo_nap, memo_forget and memo_delete are refused",
		);
		const forced = event();
		forced.systemPromptOptions.forceSystemPrompt = "custom";
		const [result] = (await emit("before_agent_start", forced)) as Array<{ systemPrompt?: string }>;
		expect(result?.systemPrompt).toMatch(/^base\n\n<optmem_read_only>\n.+\n<\/optmem_read_only>$/s);
	});

	it("tells a session without OptMem tools (a subagent) only what not to touch", async () => {
		process.env[NO_OPTMEM_ENV] = "1";
		const { emit } = await setup({ tools: ["read", "bash"], hasUI: false });
		const systemPromptOptions = normalizeBuildSystemPromptOptions({ cwd: work });
		await emit("before_agent_start", { type: "before_agent_start", systemPromptOptions, systemPrompt: "" });
		expect(systemPromptOptions.sections.optmem_read_only).toContain(
			"Never write, move or delete anything under ~/.optmem",
		);
		expect(systemPromptOptions.sections.optmem_read_only).not.toContain("memo_recall");
	});

	it("comes back on with the session: reload, resume and fork keep it, /new clears it", async () => {
		const { run, entries } = await setup();
		await run();
		// Same process, resumed or reloaded session that carries the marker.
		const resumed = await setup({ entries: [...entries] });
		delete process.env[NO_OPTMEM_ENV];
		await resumed.emit("session_start", { type: "session_start", reason: "resume" });
		expect(process.env[NO_OPTMEM_ENV]).toBe("1");
		expect(resumed.statuses.get("no-optmem")).toBe("OptMem read-only");
		expect((await resumed.toolCall("memo_note", { text: "x" }))?.block).toBe(true);
		expect(markers(resumed.entries)).toHaveLength(1);
		// A new session in the same process: no marker, the variable was set by the command.
		const fresh = await setup();
		await fresh.emit("session_start", { type: "session_start", reason: "new" });
		expect(process.env[NO_OPTMEM_ENV]).toBeUndefined();
		expect(fresh.statuses.get("no-optmem")).toBeUndefined();
		expect(await fresh.toolCall("memo_note", { text: "x" })).toBeUndefined();
	});

	it("cannot be lifted in a process launched with PHI_NO_OPTMEM=1, and records it in the session", async () => {
		__testing.setInheritedAtLaunch(true);
		process.env[NO_OPTMEM_ENV] = "1";
		const { emit, entries, toolCall, run, notify } = await setup();
		await emit("session_start", { type: "session_start", reason: "new" });
		expect(process.env[NO_OPTMEM_ENV]).toBe("1");
		expect(markers(entries)).toHaveLength(1);
		expect((await toolCall("memo_nap", {}))?.block).toBe(true);
		await run();
		expect(notify.mock.calls[0]?.[0]).toMatch(/started with PHI_NO_OPTMEM=1/);
	});

	it("turns on from /skill:no-optmem and leaves other input alone", async () => {
		const { emit } = await setup();
		expect(await emit("input", { type: "input", text: "/no-optmemx", source: "interactive" })).toEqual([
			{ action: "continue" },
		]);
		expect(process.env[NO_OPTMEM_ENV]).toBeUndefined();
		expect(
			await emit("input", { type: "input", text: "/skill:no-optmem then fix it", source: "interactive" }),
		).toEqual([{ action: "continue" }]);
		expect(process.env[NO_OPTMEM_ENV]).toBe("1");
	});

	it("names a store that OPTMEM_DIR moved out of ~/.optmem", () => {
		expect(__testing.promptBlock(false, {})).toContain("under ~/.optmem)");
		expect(__testing.promptBlock(false, { OPTMEM_DIR: "/x/mem" })).toContain("under ~/.optmem and /x/mem");
		expect(__testing.promptBlock(true, { OPTMEM_DIR: "~/.optmem/other" })).toContain("under ~/.optmem.");
	});

	it("store roots follow OptMem's own resolution", () => {
		expect(optmemStoreRoots({})).toEqual([join(homedir(), ".optmem")]);
		expect(optmemStoreRoots({ OPTMEM_DIR: "/a", MEMORY_DIR: "/b" })).toContain("/a");
		expect(optmemStoreRoots({ OPTMEM_DIR: "/a", MEMORY_DIR: "/b" })).not.toContain("/b");
		expect(optmemStoreRoots({ MEMORY_DIR: "~/m" })).toContain(join(homedir(), "m"));
		expect(isOptmemShellCommand("ls /a/LOG2.txt", { OPTMEM_DIR: "/a" })).toBe(true);
	});
});

describe("/no-optmem propagation", () => {
	it("subagents inherit it through process.env", async () => {
		const { run } = await setup();
		await run();
		// The subagent runner spawns children with { ...process.env, ...options.env }.
		expect({ ...process.env }[NO_OPTMEM_ENV]).toBe("1");
	});

	it("overseer threads of a read-only overseer get it, others do not", () => {
		expect(threadEnv("sid", "boss", "api", undefined, { [NO_OPTMEM_ENV]: "1" })).toMatchObject({
			[NO_OPTMEM_ENV]: "1",
		});
		expect(threadEnv("sid", "boss", "api", undefined, {})).not.toHaveProperty(NO_OPTMEM_ENV);
		expect(filterThreadEnv({ [NO_OPTMEM_ENV]: "1", PHI_NO_OTHER: "x" })).toEqual({ [NO_OPTMEM_ENV]: "1" });
	});

	it("a hub started from a read-only session does not pass it to every session it starts", () => {
		expect(cleanChildEnv({ [NO_OPTMEM_ENV]: "1", A: "1" })).toEqual({ A: "1" });
	});
});
