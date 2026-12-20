import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registryPath, ThreadRegistry } from "../src/extensions/overseer/registry.ts";
import {
	DEFAULT_WATCH,
	OVERSEER_BOARD_ENTRY,
	OVERSEER_EVENT_TYPE,
	type ThreadRecord,
} from "../src/extensions/overseer/types.ts";
import { HubControlError } from "../src/remote/hub/control.ts";
import type { PendingQuestion, SessionSummary } from "../src/remote/protocol.ts";
import { FakeHub, fakeRunner, type Mounted, mountOverseer, summary, testDeps } from "./overseer-helpers.ts";

const OVERSEER = "0190aaaa-0000-7000-8000-00000000beef";
const THREAD_ID = "0190bbbb-1111-7000-8000-000000000001";
const OTHER_THREAD_ID = "0190bbbb-2222-7000-8000-000000000002";
/** `summary.overseer` of a session this overseer started. */
const MINE = { sessionId: OVERSEER };

let root: string;
let agentDir: string;
let work: string;
const mounted: Mounted[] = [];

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "phi-overseer-manager-"));
	agentDir = join(root, "agent");
	work = join(root, "work");
	mkdirSync(work, { recursive: true });
});

afterEach(async () => {
	for (const m of mounted.splice(0)) await m.fire("session_shutdown");
	rmSync(root, { recursive: true, force: true });
});

async function mount(
	hub: FakeHub,
	deps: Parameters<typeof testDeps>[2] = {},
	extra: Partial<Parameters<typeof mountOverseer>[0]> = {},
) {
	const m = await mountOverseer({
		deps: testDeps(hub, agentDir, deps),
		sessionId: OVERSEER,
		cwd: work,
		sessionName: "boss",
		models: ["exowatt/luna", "anthropic/claude-opus-5-5"],
		...extra,
	});
	mounted.push(m);
	await m.fire("session_start");
	return m;
}

function seed(records: ThreadRecord[]): void {
	const registry = new ThreadRegistry(agentDir, OVERSEER);
	registry.threads = records;
	registry.save();
}

function record(name: string, sessionId: string, extra: Partial<ThreadRecord> = {}): ThreadRecord {
	return {
		name,
		sessionId,
		backend: "headless",
		cwd: "/tmp",
		createdAt: 0,
		watch: { ...DEFAULT_WATCH },
		state: "running",
		registered: true,
		...extra,
	};
}

function stored(): ThreadRecord[] {
	return (JSON.parse(readFileSync(registryPath(agentDir, OVERSEER), "utf8")) as { threads: ThreadRecord[] }).threads;
}

describe("overseer extension gating", () => {
	it("registers the manager tool and command in top-level sessions only", async () => {
		const hub = new FakeHub();
		const m = await mount(hub);
		expect([...m.extension.tools.keys()]).toEqual(["overseer"]);
		expect(m.extension.commands.has("threads")).toBe(true);
		expect(m.extension.messageRenderers.has(OVERSEER_EVENT_TYPE)).toBe(true);
		// Nothing touches the hub until the tool is used.
		expect(hub.connects).toBe(0);

		for (const env of [{ PI_SUBAGENT_ID: "x" }, { PHI_OVERSEER: "0" }]) {
			const off = await mountOverseer({ deps: testDeps(hub, agentDir, { env }), cwd: work });
			expect(off.extension.tools.size).toBe(0);
			expect(off.extension.handlers.size).toBe(0);
		}
		const asThread = await mountOverseer({
			deps: testDeps(hub, agentDir, { env: { PHI_OVERSEER_SESSION_ID: OVERSEER, PHI_OVERSEER_THREAD: "api" } }),
			cwd: work,
		});
		expect([...asThread.extension.tools.keys()].sort()).toEqual(["overseer", "report_to_overseer"]);
	});
});

describe("overseer spawn", () => {
	it("spawns a headless thread through the hub with the thread env and pinned model", async () => {
		const hub = new FakeHub();
		hub.handlers["session.spawn"] = () => ({ sessionId: THREAD_ID, cwd: work, pid: 777 });
		const m = await mount(hub);
		const result = await m.call({
			action: "spawn",
			name: "api",
			prompt: "Add filters. Done when tests pass.",
			model: "exowatt/luna:max",
			backend: "headless",
			subagentModels: { default: "exowatt/luna:max", allow: ["exowatt/*"] },
			appendSystemPrompt: "Be terse.",
			watch: { stallMinutes: 30 },
		});
		const spawn = hub.ops("session.spawn")[0];
		expect(spawn).toMatchObject({
			cwd: realpathSync(work),
			prompt: "Add filters. Done when tests pass.",
			provider: "exowatt",
			modelId: "luna",
			thinkingLevel: "max",
			name: "api",
			appendSystemPrompt: "Be terse.",
			env: {
				PHI_OVERSEER_SESSION_ID: OVERSEER,
				PHI_OVERSEER_NAME: "boss",
				PHI_OVERSEER_THREAD: "api",
				PHI_SUBAGENT_MODEL_DEFAULT: "exowatt/luna:max",
				PHI_SUBAGENT_MODEL_ALLOW: "exowatt/*",
			},
		});
		expect(spawn).not.toHaveProperty("serviceTier");
		expect(result.text.split("\n")[0]).toBe(
			`Started thread "api" (${THREAD_ID}) · headless pid 777 · exowatt/luna:max · ${work}`,
		);
		expect(result.text).toContain("watching: idle on · stall 30m · heartbeat off".replace("watching", "Watching"));
		expect(stored()).toMatchObject([
			{
				name: "api",
				sessionId: THREAD_ID,
				backend: "headless",
				pid: 777,
				model: "exowatt/luna",
				thinking: "max",
				state: "running",
			},
		]);
		expect(statSync(registryPath(agentDir, OVERSEER)).mode & 0o777).toBe(0o600);
		expect(m.statuses.at(-1)).toBe("threads 1 idle");
	});

	it("inherits this session's model and thinking when none is given", async () => {
		const hub = new FakeHub();
		hub.handlers["session.spawn"] = () => ({ sessionId: THREAD_ID, cwd: work });
		const m = await mount(hub, {}, { thinking: "high" });
		await m.call({ action: "spawn", name: "api", prompt: "go", backend: "headless" });
		expect(hub.ops("session.spawn")[0]).toMatchObject({
			provider: "anthropic",
			modelId: "claude-opus-5-5",
			thinkingLevel: "high",
		});
	});

	it("auto spawns headless even inside a terminal app with its CLI and tmux on PATH", async () => {
		const hub = new FakeHub();
		hub.handlers["session.spawn"] = () => ({
			sessionId: hub.ops("session.spawn").length === 1 ? THREAD_ID : OTHER_THREAD_ID,
			cwd: work,
			pid: 777,
		});
		const run = fakeRunner();
		const m = await mount(hub, {
			env: { PHI_CLIENT: "forca", TMUX: "/tmp/tmux-1000/default,1,0" },
			which: (c) => `/bin/${c}`,
			run,
		});
		for (const backend of [undefined, "auto"]) {
			const name = `api-${backend ?? "none"}`;
			const result = await m.call({ action: "spawn", name, prompt: "go", ...(backend ? { backend } : {}) });
			expect(result.text.split("\n")[0]).toContain("· headless pid 777 ·");
		}
		expect(hub.ops("session.spawn")).toHaveLength(2);
		// Nothing on the machine was asked or launched.
		expect(run.calls).toEqual([]);
		expect(stored().map((t) => t.backend)).toEqual(["headless", "headless"]);
		expect(existsSync(join(agentDir, "overseer", "launch"))).toBe(false);
	});

	it("spawns a headless thread in fast mode and shows it on the board", async () => {
		const hub = new FakeHub();
		hub.handlers["session.spawn"] = () => ({ sessionId: THREAD_ID, cwd: work, pid: 777 });
		const m = await mount(hub);
		const result = await m.call({
			action: "spawn",
			name: "api",
			prompt: "go",
			model: "anthropic/claude-opus-5-5:high",
			fast: true,
		});
		expect(hub.ops("session.spawn")[0]).toMatchObject({
			provider: "anthropic",
			modelId: "claude-opus-5-5",
			serviceTier: "fast",
		});
		expect(result.text.split("\n")[0]).toBe(
			`Started thread "api" (${THREAD_ID}) · headless pid 777 · anthropic/claude-opus-5-5:high · ↯ fast · ${work}`,
		);
		expect(stored()[0]).toMatchObject({ backend: "headless", fast: true });
		hub.sessions = [summary({ sessionId: THREAD_ID, kind: "headless", overseer: MINE, fast: true })];
		const board = await m.call({ action: "list" });
		expect(board.text.split("\n")[1]).toMatch(
			/^api +0190bbbb +headless +idle +ok +anthropic\/claude-opus-5-5:high ↯ fast /,
		);
		// Turned off from the phone (not through this overseer): the live session's word wins.
		hub.sessions = [summary({ sessionId: THREAD_ID, kind: "headless", overseer: MINE })];
		const off = await m.call({ action: "list" });
		expect(off.text.split("\n")[1]).toMatch(/^api +0190bbbb +headless +idle +ok +anthropic\/claude-opus-5-5:high /);
		expect(off.text.split("\n")[1]).not.toContain("↯ fast");
	});

	it("spawns a tmux thread (asked for by name) via a launcher, in fast mode, and waits for it to register", async () => {
		const hub = new FakeHub();
		let lists = 0;
		hub.handlers["sessions.list"] = () => {
			lists++;
			return {
				sessions:
					lists >= 4
						? [
								summary({
									sessionId: THREAD_ID,
									status: "working",
									lastActivityAt: 1_000_000,
									overseer: { sessionId: OVERSEER, thread: "api" },
									tmux: { session: "phi-api", socket: "phi-overseer" },
									fast: true,
								}),
							]
						: [],
			};
		};
		const run = fakeRunner();
		const m = await mount(hub, { which: (c) => (c === "tmux" ? "/bin/tmux" : undefined), run });
		const result = await m.call({
			action: "spawn",
			name: "api",
			prompt: "go",
			model: "exowatt/luna",
			thinking: "high",
			backend: "tmux",
			fast: true,
		});
		expect(result.text).toContain(
			`Started thread "api" (${THREAD_ID}) · tmux phi-api (attach: tmux -L phi-overseer attach -t =phi-api) · exowatt/luna:high · ↯ fast`,
		);
		const launcher = join(agentDir, "overseer", "launch", `${THREAD_ID}.sh`);
		expect(statSync(launcher).mode & 0o777).toBe(0o700);
		const script = readFileSync(launcher, "utf8");
		expect(script).toContain(
			`exec '/opt/phi/bin/phi' '--session-id' '${THREAD_ID}' '--model' 'exowatt/luna' '--thinking' 'high' '--service-tier' 'fast' '--name' 'api' --`,
		);
		expect(script).toContain(`export PHI_OVERSEER_SESSION_ID='${OVERSEER}'`);
		expect(run.calls[0].args).toEqual([
			"-L",
			"phi-overseer",
			"new-session",
			"-d",
			"-s",
			"phi-api",
			"-c",
			realpathSync(work),
			`sh '${launcher}'`,
		]);
		expect(stored()[0]).toMatchObject({
			backend: "tmux",
			tmuxSession: "phi-api",
			tmuxSocket: "phi-overseer",
			launcher,
			fast: true,
			registered: true,
			lastStatus: "working",
		});
		expect(hub.ops("session.spawn")).toEqual([]);
	});

	it("reports a tmux thread that never registers with its launcher and session, keeping the record", async () => {
		const hub = new FakeHub();
		const m = await mount(hub, { which: (c) => (c === "tmux" ? "/bin/tmux" : undefined) });
		await expect(m.call({ action: "spawn", name: "slow", prompt: "go", backend: "tmux" })).rejects.toThrow(
			/did not register with the phi remote hub within 60 s\. tmux session phi-slow: inspect with `tmux -L phi-overseer capture-pane -p -t =phi-slow:`\. Launcher: .*\.sh\. The record is kept/,
		);
		expect(stored()[0]).toMatchObject({ name: "slow", registered: false, state: "running", tmuxSession: "phi-slow" });
		await expect(m.call({ action: "spawn", name: "slow", prompt: "go", backend: "tmux" })).rejects.toThrow(
			/already exists/,
		);
	});

	it("frees the name when a tmux thread dies before registering", async () => {
		const hub = new FakeHub();
		const run = fakeRunner([
			{ match: (c) => c.args[2] === "has-session", result: { code: 1, stderr: "can't find session" } },
		]);
		const m = await mount(hub, { which: (c) => (c === "tmux" ? "/bin/tmux" : undefined), run });
		await expect(m.call({ action: "spawn", name: "dead", prompt: "go", backend: "tmux" })).rejects.toThrow(
			/exited before registering: its tmux session phi-dead is gone/,
		);
		expect(run.calls[0].args.slice(0, 7)).toEqual([
			"-L",
			"phi-overseer",
			"new-session",
			"-d",
			"-s",
			"phi-dead",
			"-c",
		]);
		expect(run.calls.at(-1)?.args.slice(0, 3)).toEqual(["-L", "phi-overseer", "has-session"]);
		expect(stored()[0]).toMatchObject({
			name: "dead",
			state: "closed",
			tmuxSession: "phi-dead",
			tmuxSocket: "phi-overseer",
		});
	});

	it("validates before launching anything", async () => {
		const hub = new FakeHub();
		const run = fakeRunner();
		const m = await mount(hub, { run });
		await expect(m.call({ action: "spawn", name: "x", prompt: "go", model: "exowatt/lunaa" })).rejects.toThrow(
			/Unknown model "exowatt\/lunaa". Close matches: exowatt\/luna/,
		);
		await expect(m.call({ action: "spawn", name: "x" })).rejects.toThrow(/needs "prompt"/);
		await expect(m.call({ action: "spawn", prompt: "go" })).rejects.toThrow(/needs "name"/);
		await expect(m.call({ action: "spawn", name: "x", prompt: "go", cwd: "/no/such/dir" })).rejects.toThrow(
			/cwd does not exist/,
		);
		expect(hub.calls).toEqual([]);
		expect(run.calls).toEqual([]);
	});

	it("starts the hub when it is not running and fails clearly when it cannot", async () => {
		const hub = new FakeHub();
		hub.down = true;
		let started = 0;
		hub.handlers["session.spawn"] = () => ({ sessionId: THREAD_ID, cwd: work });
		const m = await mount(hub, {
			startHub: async () => {
				started++;
				hub.down = false;
				return "started";
			},
		});
		await m.call({ action: "spawn", name: "api", prompt: "go", backend: "headless" });
		expect(started).toBe(1);

		const dead = new FakeHub();
		dead.down = true;
		const m2 = await mount(dead);
		await expect(m2.call({ action: "spawn", name: "api2", prompt: "go", backend: "headless" })).rejects.toThrow(
			/phi remote hub is not running and could not be started .*See \/tmp\/hub\.log/,
		);
	});

	it("explains an old hub that lacks overseer control", async () => {
		const hub = new FakeHub();
		hub.handlers["sessions.list"] = () => {
			throw new HubControlError("bad_request", "unknown control op: sessions.list");
		};
		const m = await mount(hub);
		await expect(m.call({ action: "spawn", name: "api", prompt: "go", backend: "headless" })).rejects.toThrow(
			/does not support "sessions\.list" \(it predates overseer control\)/,
		);
	});
});

describe("overseer thread control", () => {
	async function withThreads(
		records: ThreadRecord[],
		live: SessionSummary[],
		deps: Parameters<typeof testDeps>[2] = {},
	) {
		seed(records);
		const hub = new FakeHub();
		hub.sessions = live;
		const m = await mount(hub, deps);
		return { hub, m };
	}

	it("sends framed messages over the agent channel, slash commands raw as prompts, with the requested mode", async () => {
		const { hub, m } = await withThreads([record("api", THREAD_ID)], [summary({ sessionId: THREAD_ID })]);
		const sent = await m.call({ action: "send", target: "api", message: "Use v2 of the schema.\nThen rerun." });
		// auto -> steer: an agent message waits behind the user's own messages either way.
		expect(hub.ops("session.message")).toEqual([
			{
				op: "session.message",
				sessionId: THREAD_ID,
				text: "[overseer boss (0190aaaa)]\nUse v2 of the schema.\nThen rerun.",
				mode: "steer",
				from: "overseer boss (0190aaaa)",
			},
		]);
		expect(hub.ops("session.prompt")).toEqual([]);
		expect(sent.text).toContain("Its reply arrives as an [overseer] update");
		expect(stored()[0].awaitingReplySince).toBeDefined();
		await m.call({ action: "send", target: "api", message: "after your turn", mode: "followUp" });
		expect(hub.ops("session.message")[1]).toMatchObject({ mode: "followUp" });
		await m.call({ action: "send", target: "0190bbbb", message: "/compact keep decisions", mode: "followUp" });
		expect(hub.ops("session.prompt")[0]).toMatchObject({ text: "/compact keep decisions", mode: "followUp" });
		expect(hub.ops("session.message")).toHaveLength(2);
		await expect(m.call({ action: "send", target: "nobody", message: "hi" })).rejects.toThrow(
			/No thread "nobody"\. Known: api/,
		);
		await expect(m.call({ action: "send", target: "api" })).rejects.toThrow(/needs "message"/);
	});

	it("falls back to session.prompt when the hub or the thread predates the agent channel", async () => {
		for (const unknown of ["unknown control op: session.message", "unknown op: agentMessage"]) {
			const { hub, m } = await withThreads([record("api", THREAD_ID)], [summary({ sessionId: THREAD_ID })]);
			hub.handlers["session.message"] = () => {
				throw new HubControlError("bad_request", unknown);
			};
			await m.call({ action: "send", target: "api", message: "hello" });
			expect(hub.ops("session.message")).toHaveLength(1);
			expect(hub.ops("session.prompt")).toEqual([
				{ op: "session.prompt", sessionId: THREAD_ID, text: "[overseer boss (0190aaaa)]\nhello", mode: "auto" },
			]);
			expect(stored()[0].awaitingReplySince).toBeDefined();
		}
	});

	it("does not fall back on other session.message errors", async () => {
		const { hub, m } = await withThreads([record("api", THREAD_ID)], [summary({ sessionId: THREAD_ID })]);
		hub.handlers["session.message"] = () => {
			throw new HubControlError("busy", "session is being transferred");
		};
		await expect(m.call({ action: "send", target: "api", message: "hello" })).rejects.toThrow(
			/hub session\.message: busy: session is being transferred/,
		);
		expect(hub.ops("session.prompt")).toEqual([]);
	});

	it("refuses to send to an exited thread and points at resume", async () => {
		const { m } = await withThreads([record("api", THREAD_ID, { state: "exited" })], []);
		await expect(m.call({ action: "send", target: "api", message: "hi" })).rejects.toThrow(/has exited\. Resume it/);
	});

	it("aborts and switches model and thinking", async () => {
		const { hub, m } = await withThreads(
			[record("api", THREAD_ID)],
			[summary({ sessionId: THREAD_ID, status: "working", lastActivityAt: 1_000_000 })],
		);
		await m.call({ action: "abort", target: "api" });
		expect(hub.ops("session.abort")).toHaveLength(1);
		const changed = await m.call({ action: "model", target: "api", model: "anthropic/claude-opus-5-5:xhigh" });
		expect(hub.ops("session.setModel")[0]).toMatchObject({ provider: "anthropic", modelId: "claude-opus-5-5" });
		expect(hub.ops("session.setThinking")[0]).toMatchObject({ level: "xhigh" });
		expect(changed.text).toBe('"api" now runs anthropic/claude-opus-5-5:xhigh (applies from its next turn).');
		await m.call({ action: "model", target: "api", thinking: "low" });
		expect(hub.ops("session.setModel")).toHaveLength(1);
		expect(hub.ops("session.setThinking")[1]).toMatchObject({ level: "low" });
		await expect(m.call({ action: "model", target: "api" })).rejects.toThrow(/needs "model".*"fast"/);
	});

	it("turns fast mode on and off with model {fast}, alone or after a model switch", async () => {
		const { hub, m } = await withThreads([record("api", THREAD_ID)], [summary({ sessionId: THREAD_ID })]);
		hub.handlers["session.setServiceTier"] = (op) => ({ serviceTier: op.tier, fastSupported: true });
		const on = await m.call({ action: "model", target: "api", fast: true });
		expect(hub.ops("session.setServiceTier")).toEqual([
			{ op: "session.setServiceTier", sessionId: THREAD_ID, tier: "fast" },
		]);
		expect(hub.ops("session.setModel")).toEqual([]);
		expect(hub.ops("session.setThinking")).toEqual([]);
		expect(on.text).toContain("· ↯ fast (applies from its next turn).");
		expect(on.details).toMatchObject({ fast: true, serviceTier: "fast", fastSupported: true });
		expect(stored()[0].fast).toBe(true);
		// The model switch goes first: fast mode depends on the model in effect.
		const off = await m.call({ action: "model", target: "api", model: "anthropic/claude-opus-5-5", fast: false });
		expect(hub.calls.map((c) => c.op).filter((op) => op.startsWith("session.set"))).toEqual([
			"session.setServiceTier",
			"session.setModel",
			"session.setServiceTier",
		]);
		expect(hub.ops("session.setServiceTier")[1]).toMatchObject({ tier: "default" });
		expect(off.text).toBe('"api" now runs anthropic/claude-opus-5-5 · fast mode off (applies from its next turn).');
		expect(stored()[0]).not.toHaveProperty("fast");
		// A tier the thread did not take is not recorded as fast.
		hub.handlers["session.setServiceTier"] = () => ({ serviceTier: "default", fastSupported: false });
		const refused = await m.call({ action: "model", target: "api", fast: true });
		expect(refused.text).toContain("fast mode not on (the thread reports the default tier)");
		expect(stored()[0]).not.toHaveProperty("fast");
	});

	it("explains a hub or thread too old for fast-mode control, and passes other hub errors on", async () => {
		const { hub, m } = await withThreads([record("api", THREAD_ID)], [summary({ sessionId: THREAD_ID })]);
		hub.handlers["session.setServiceTier"] = () => {
			throw new HubControlError("bad_request", "unknown control op: session.setServiceTier");
		};
		await expect(m.call({ action: "model", target: "api", fast: true })).rejects.toThrow(
			"The running phi remote hub predates fast-mode control (session.setServiceTier needs phi 1.4.0-exo.49 or newer). Restart it on this phi with `phi remote install` (headless sessions it runs end), then try again.",
		);
		hub.handlers["session.setServiceTier"] = () => {
			throw new HubControlError("bad_request", "unknown op: setServiceTier");
		};
		await expect(m.call({ action: "model", target: "api", fast: true })).rejects.toThrow(
			/This thread runs a phi that predates fast-mode control \(needs phi 1\.4\.0-exo\.49 or newer\)/,
		);
		hub.handlers["session.setServiceTier"] = () => {
			throw new HubControlError("bad_request", "exowatt/luna has no fast mode");
		};
		await expect(m.call({ action: "model", target: "api", fast: true })).rejects.toThrow(
			"hub session.setServiceTier: bad_request: exowatt/luna has no fast mode",
		);
		// A model switch that went through before the refusal stays recorded; fast does not.
		await expect(
			m.call({ action: "model", target: "api", model: "anthropic/claude-opus-5-5:high", fast: true }),
		).rejects.toThrow(/has no fast mode/);
		expect(stored()[0]).toMatchObject({ model: "anthropic/claude-opus-5-5", thinking: "high" });
		expect(stored()[0]).not.toHaveProperty("fast");
	});

	describe("answer", () => {
		const form: PendingQuestion = {
			id: "k3",
			kind: "questionnaire",
			askedAt: 1,
			questions: [
				{
					question: "Region?",
					header: "Region",
					options: [{ label: "us-east-1" }, { label: "eu-west-1" }],
					multiSelect: false,
					allowOther: true,
				},
				{ question: "Notes?", header: "Notes", options: [], multiSelect: false, allowOther: true },
			],
		};
		const asking = () => [
			summary({ sessionId: THREAD_ID, status: "working", overseer: { ...MINE, thread: "api" }, questions: [form] }),
		];

		it("answers and cancels a question a thread waits on through the hub's session.answer", async () => {
			const { hub, m } = await withThreads([record("api", THREAD_ID)], asking());
			const answered = await m.call({
				action: "answer",
				target: "api",
				questionId: "k3",
				answers: [{ selected: ["us-east-1"] }, {}],
			});
			expect(hub.ops("session.answer")).toEqual([
				{
					op: "session.answer",
					sessionId: THREAD_ID,
					questionId: "k3",
					answers: [{ selected: ["us-east-1"] }, null],
				},
			]);
			expect(answered.text).toBe(
				'Answered question k3 of "api"; it continues. Its next update arrives as an [overseer] message.',
			);
			expect(answered.details).toEqual({
				action: "answer",
				sessionId: THREAD_ID,
				questionId: "k3",
				kind: "questionnaire",
				cancel: false,
			});
			await m.call({ action: "answer", target: "api", questionId: "k3", answers: [{}, { other: "ship it" }] });
			expect(hub.ops("session.answer")[1]).toMatchObject({ answers: [null, { selected: [], other: "ship it" }] });
			const cancelled = await m.call({ action: "answer", target: "api", questionId: "k3", cancel: true });
			expect(hub.ops("session.answer")[2]).toEqual({
				op: "session.answer",
				sessionId: THREAD_ID,
				questionId: "k3",
				cancel: true,
			});
			expect(cancelled.text).toContain('Cancelled question k3 of "api"');
		});

		it("checks the question before calling the hub", async () => {
			const { hub, m } = await withThreads([record("api", THREAD_ID), record("gone", OTHER_THREAD_ID)], asking());
			await expect(m.call({ action: "answer", target: "api", answers: [] })).rejects.toThrow(
				'action "answer" needs "questionId".',
			);
			await expect(m.call({ action: "answer", target: "api", questionId: "k3" })).rejects.toThrow(
				'answer needs "answers" (one entry per question, in order) or cancel: true.',
			);
			await expect(m.call({ action: "answer", target: "api", questionId: "k9", cancel: true })).rejects.toThrow(
				'Question "k9" is not waiting in "api" (answered in its terminal, cancelled, timed out, or the thread restarted). Waiting now: k3 (questionnaire).',
			);
			await expect(m.call({ action: "answer", target: "gone", questionId: "k3", cancel: true })).rejects.toThrow(
				'"gone" is not live; a question it asked ended with it.',
			);
			expect(hub.ops("session.answer")).toEqual([]);
		});

		it("explains a hub too old for answers and passes the thread's refusal on", async () => {
			const { hub, m } = await withThreads([record("api", THREAD_ID)], asking());
			hub.handlers["session.answer"] = () => {
				throw new HubControlError("bad_request", "unknown control op: session.answer");
			};
			await expect(m.call({ action: "answer", target: "api", questionId: "k3", cancel: true })).rejects.toThrow(
				"The running phi remote hub predates overseer answers (control op session.answer). Restart it on this phi with `phi remote install` (headless sessions it runs end), then answer again.",
			);
			hub.handlers["session.answer"] = () => {
				throw new HubControlError("bad_request", 'answer 1: "us-west-9" is not one of the options');
			};
			await expect(
				m.call({ action: "answer", target: "api", questionId: "k3", answers: [{ selected: ["us-west-9"] }] }),
			).rejects.toThrow('hub session.answer: bad_request: answer 1: "us-west-9" is not one of the options');
		});

		it("wakes the overseer with a thread's question as a steer, with the answer call", async () => {
			const { m } = await withThreads([record("api", THREAD_ID, { lastStatus: "working" })], asking());
			// session_start polls once; the batch goes out after the coalescing window.
			await new Promise((resolve) => setTimeout(resolve, 3_200));
			expect(m.sent).toHaveLength(1);
			expect(m.sent[0].options).toEqual({ deliverAs: "steer", triggerTurn: true });
			const content = String(m.sent[0].message.content);
			expect(content).toContain("── api · question · k3 · questionnaire · 2 questions");
			expect(content).toContain(
				'Answer: overseer {action:"answer", target:"api", questionId:"k3", answers:[{selected:["us-east-1"]}, {other:"<text>"}]}',
			);
			expect(stored()[0].notifiedQuestions).toEqual(["k3@1"]);
		}, 10_000);
	});

	it("keeps the label of the model a running turn started on when the model is switched", async () => {
		const sonnet = { provider: "anthropic", id: "claude-sonnet-5" };
		const OTHER_ID = "0190cccc-2222-7000-8000-000000000002";
		const { hub, m } = await withThreads(
			[record("b", THREAD_ID), record("idle", OTHER_ID)],
			[
				summary({ sessionId: THREAD_ID, status: "working", model: sonnet, thinkingLevel: "medium" }),
				summary({ sessionId: OTHER_ID, status: "idle", model: sonnet, thinkingLevel: "medium" }),
			],
		);
		await m.call({ action: "model", target: "b", thinking: "low" });
		await m.call({ action: "model", target: "idle", thinking: "low" });
		expect(hub.ops("session.setThinking").map((op) => op.level)).toEqual(["low", "low"]);
		expect(stored().map((thread) => [thread.name, thread.thinking, thread.turnModel])).toEqual([
			["b", "low", "anthropic/claude-sonnet-5:medium"],
			// Idle: its next turn runs on the new model, so nothing is pinned.
			["idle", "low", undefined],
		]);
	});

	it("loads a legacy terminal-tab record as external and closes it through the hub with the overseer id", async () => {
		const launcher = join(agentDir, "overseer", "launch", `${THREAD_ID}.sh`);
		mkdirSync(join(agentDir, "overseer", "launch"), { recursive: true });
		writeFileSync(launcher, "#!/bin/sh\n");
		// As written by an older overseer, before threads were always headless.
		writeFileSync(
			registryPath(agentDir, OVERSEER),
			JSON.stringify({
				version: 1,
				overseerSessionId: OVERSEER,
				threads: [{ ...record("api", THREAD_ID), backend: "forca", terminal: "term_api", launcher }],
			}),
		);
		const run = fakeRunner();
		const hub = new FakeHub();
		hub.sessions = [summary({ sessionId: THREAD_ID, status: "working", lastActivityAt: 1_000_000, overseer: MINE })];
		const m = await mount(hub, { run });
		const board = await m.call({ action: "list" });
		expect(board.text.split("\n")[1]).toMatch(/^api +0190bbbb +external +working /);
		hub.handlers["session.close"] = () => {
			hub.sessions = [];
			return {};
		};
		const result = await m.call({ action: "close", target: "api" });
		expect(hub.calls.map((c) => c.op).filter((op) => op !== "sessions.list")).toEqual([
			"session.abort",
			"session.close",
		]);
		expect(hub.ops("session.close")[0]).toMatchObject({ sessionId: THREAD_ID, overseer: OVERSEER });
		expect(run.calls).toEqual([]);
		expect(result.text).toBe(
			`Closed "api": aborted its turn; session closed. Resume it later with overseer {action:"resume", target:"${THREAD_ID}"}.`,
		);
		const closed = stored()[0];
		expect(closed).toMatchObject({ state: "closed", backend: "external" });
		expect(closed).not.toHaveProperty("terminal");
		expect(closed).not.toHaveProperty("launcher");
		expect(existsSync(launcher)).toBe(false);
		expect(m.statuses.at(-1)).toBeUndefined();
	});

	it("keeps only a tmux session that could not be killed on the closed record", async () => {
		const run = fakeRunner([
			{ match: (c) => c.command === "tmux", result: { code: 1, stderr: "permission denied" } },
		]);
		const launcher = join(agentDir, "overseer", "launch", `${THREAD_ID}.sh`);
		const { hub, m } = await withThreads(
			[
				record("api", THREAD_ID, {
					backend: "tmux",
					tmuxSession: "phi-api",
					tmuxSocket: "phi-overseer",
					launcher,
					turnModel: "x/y:low",
				}),
			],
			[summary({ sessionId: THREAD_ID, overseer: MINE })],
			{ run },
		);
		hub.handlers["session.close"] = () => {
			hub.sessions = [];
			return {};
		};
		const result = await m.call({ action: "close", target: "api" });
		expect(result.text).toContain("session closed; tmux kill failed: permission denied");
		const closed = stored()[0];
		expect(closed).toMatchObject({ state: "closed", tmuxSession: "phi-api", tmuxSocket: "phi-overseer" });
		expect(closed).not.toHaveProperty("launcher");
		expect(closed).not.toHaveProperty("turnModel");
	});

	it("still closes the terminal when an older hub refuses the ctl close", async () => {
		const run = fakeRunner();
		const { hub, m } = await withThreads(
			[record("api", THREAD_ID, { backend: "tmux", tmuxSession: "phi-api" })],
			[summary({ sessionId: THREAD_ID, overseer: MINE })],
			{ run },
		);
		hub.handlers["session.close"] = () => {
			throw new HubControlError("forbidden", "not your thread");
		};
		const result = await m.call({ action: "close", target: "api" });
		expect(run.calls.map((c) => [c.command, ...c.args])).toEqual([["tmux", "kill-session", "-t", "=phi-api"]]);
		expect(result.text).toContain(
			"ctl close refused: hub session.close: forbidden: not your thread; tmux phi-api killed",
		);
		expect(stored()[0].state).toBe("closed");
	});

	it("kills a private-server thread on its own tmux server; a legacy record keeps the old target", async () => {
		const run = fakeRunner();
		const { hub, m } = await withThreads(
			[
				record("api", THREAD_ID, { backend: "tmux", tmuxSession: "phi-api", tmuxSocket: "phi-overseer" }),
				record("old", OTHER_THREAD_ID, { backend: "tmux", tmuxSession: "phi-old" }),
			],
			[summary({ sessionId: THREAD_ID, overseer: MINE }), summary({ sessionId: OTHER_THREAD_ID, overseer: MINE })],
			{ run },
		);
		hub.handlers["session.close"] = () => {
			throw new HubControlError("forbidden", "not your thread");
		};
		await m.call({ action: "close", target: "api" });
		await m.call({ action: "close", target: "old" });
		expect(run.calls.map((c) => [c.command, ...c.args])).toEqual([
			["tmux", "-L", "phi-overseer", "kill-session", "-t", "=phi-api"],
			["tmux", "kill-session", "-t", "=phi-old"],
		]);
		expect(run.calls[0].options?.env?.TMUX).toBeUndefined();
		expect(stored().every((r) => !("tmuxSocket" in r))).toBe(true);
	});

	it("reports a tmux session that ended with its phi as already ended, not as a failed kill", async () => {
		const run = fakeRunner([
			{
				match: (c) => c.command === "tmux",
				result: { code: 1, stderr: "no server running on /tmp/tmux-1001/default" },
			},
		]);
		const { m } = await withThreads(
			[record("api", THREAD_ID, { backend: "tmux", tmuxSession: "phi-api" })],
			[summary({ sessionId: THREAD_ID, overseer: MINE })],
			{ run },
		);
		const result = await m.call({ action: "close", target: "api" });
		expect(result.text).toContain("session closed; tmux phi-api already ended");
		expect(result.text).not.toContain("kill failed");
		expect(stored()[0].state).toBe("closed");
		expect(stored()[0]).not.toHaveProperty("tmuxSession");
	});

	it("closes a headless thread through the hub only, and fails loudly when nothing closed it", async () => {
		const run = fakeRunner();
		const { hub, m } = await withThreads(
			[record("api", THREAD_ID), record("web", "0190cccc-2")],
			[
				summary({ sessionId: THREAD_ID, kind: "headless", overseer: MINE }),
				summary({ sessionId: "0190cccc-2", kind: "headless", overseer: MINE }),
			],
			{ run },
		);
		await m.call({ action: "close", target: "api" });
		expect(hub.ops("session.close")).toHaveLength(1);
		expect(run.calls).toEqual([]);
		hub.handlers["session.close"] = () => {
			throw new HubControlError("internal", "boom");
		};
		await expect(m.call({ action: "close", target: "web" })).rejects.toThrow(
			/Could not close "web": ctl close refused/,
		);
		expect(stored()[1].state).toBe("running");
	});

	it("only stops watching an adopted interactive session it does not own", async () => {
		const { hub, m } = await withThreads(
			[record("theirs", THREAD_ID, { adopted: true, backend: "external" })],
			[summary({ sessionId: THREAD_ID, status: "working", lastActivityAt: 1_000_000 })],
		);
		const result = await m.call({ action: "close", target: "theirs" });
		expect(hub.ops("session.close")).toEqual([]);
		expect(hub.ops("session.abort")).toHaveLength(1);
		expect(result.text).toContain("was not closed");
		expect(stored()[0].state).toBe("closed");
	});

	it("never ends an adopted headless session it does not own (phone, other overseer)", async () => {
		const { hub, m } = await withThreads(
			[
				record("phone", THREAD_ID, { adopted: true, backend: "headless" }),
				record("other", "0190cccc-2", { adopted: true, backend: "headless" }),
				record("gone", "0190dddd-3", { adopted: true, backend: "headless" }),
			],
			[
				summary({ sessionId: THREAD_ID, kind: "headless", status: "working", lastActivityAt: 1_000_000 }),
				summary({ sessionId: "0190cccc-2", kind: "headless", overseer: { sessionId: "0190ffff-other" } }),
			],
		);
		const phone = await m.call({ action: "close", target: "phone" });
		expect(phone.text).toContain("aborted its turn");
		expect(phone.text).toContain("headless session this overseer did not start");
		await m.call({ action: "close", target: "other" });
		await m.call({ action: "close", target: "gone" });
		expect(hub.ops("session.close")).toEqual([]);
		expect(hub.ops("session.abort")).toHaveLength(1);
		expect(stored().map((t) => t.state)).toEqual(["closed", "closed", "closed"]);
	});

	it("abort persists the cleared reply expectation", async () => {
		const { m } = await withThreads(
			[record("api", THREAD_ID, { awaitingReplySince: 5 })],
			[summary({ sessionId: THREAD_ID, status: "working", lastActivityAt: 1_000_000, overseer: MINE })],
		);
		await m.call({ action: "abort", target: "api" });
		expect(stored()[0].awaitingReplySince).toBeUndefined();
	});

	it("re-adds live threads carrying this overseer's id when the registry is lost", async () => {
		const hub = new FakeHub();
		const launch = join(agentDir, "overseer", "launch");
		mkdirSync(launch, { recursive: true });
		writeFileSync(join(launch, "0190cccc-2.sh"), "#!/bin/sh\n");
		hub.sessions = [
			summary({ sessionId: THREAD_ID, kind: "headless", overseer: { sessionId: OVERSEER, thread: "api" } }),
			summary({ sessionId: "0190cccc-2", overseer: { sessionId: OVERSEER, thread: "web" } }),
			summary({ sessionId: "0190dddd-3", name: "not mine", overseer: { sessionId: "0190ffff-other" } }),
		];
		// A session with history: session_start re-matches once on a short connection.
		const m = await mountOverseer({
			deps: testDeps(hub, agentDir),
			sessionId: OVERSEER,
			cwd: work,
			sessionName: "boss",
		});
		mounted.push(m);
		(m.ctx.sessionManager as unknown as { getLeafId: () => string }).getLeafId = () => "leaf-1";
		await m.fire("session_start");
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(stored().map((t) => [t.name, t.sessionId, t.backend, t.adopted, t.state])).toEqual([
			["api", THREAD_ID, "headless", undefined, "running"],
			["web", "0190cccc-2", "external", undefined, "running"],
		]);
		expect(stored()[1].launcher).toBe(join(launch, "0190cccc-2.sh"));
		expect(stored()[0].launcher).toBeUndefined();
		expect(hub.closed).toBeGreaterThan(0);
	});

	it("list re-adds live threads of this overseer missing from the registry", async () => {
		const hub = new FakeHub();
		const m = await mount(hub);
		expect(hub.connects).toBe(0);
		hub.sessions = [
			summary({ sessionId: THREAD_ID, kind: "headless", overseer: { sessionId: OVERSEER, thread: "api" } }),
			summary({ sessionId: "0190dddd-3", name: "not mine" }),
		];
		const board = await m.call({ action: "list" });
		expect(board.text).toContain("api");
		expect(board.text).not.toContain("not mine");
		expect(stored().map((t) => t.name)).toEqual(["api"]);
		const empty = new FakeHub();
		empty.down = true;
		const fresh = await mount(empty, {}, { sessionId: "0190aaaa-9999-7000-8000-000000000000" });
		const none = await fresh.call({ action: "list" });
		expect(none.text).not.toContain("hub");
	});

	it("resumes a closed thread headless with its env, model and fast mode", async () => {
		const run = fakeRunner();
		const launch = join(agentDir, "overseer", "launch");
		mkdirSync(launch, { recursive: true });
		writeFileSync(join(launch, `${THREAD_ID}.sh`), "#!/bin/sh\n");
		const { hub, m } = await withThreads(
			[
				record("api", THREAD_ID, {
					state: "closed",
					backend: "tmux",
					tmuxSession: "phi-api",
					tmuxSocket: "phi-overseer",
					fast: true,
					launcher: join(launch, `${THREAD_ID}.sh`),
					model: "exowatt/luna",
					thinking: "max",
					subagentModels: { default: "exowatt/luna:max" },
				}),
			],
			[],
			{ run },
		);
		hub.handlers["session.resume"] = () => ({ sessionId: THREAD_ID, cwd: "/tmp", pid: 99 });
		const result = await m.call({ action: "resume", target: "api", prompt: "continue with step 3" });
		expect(hub.ops("session.resume")[0]).toMatchObject({
			sessionId: THREAD_ID,
			prompt: "continue with step 3",
			provider: "exowatt",
			modelId: "luna",
			thinkingLevel: "max",
			serviceTier: "fast",
			env: {
				PHI_OVERSEER_SESSION_ID: OVERSEER,
				PHI_OVERSEER_THREAD: "api",
				PHI_SUBAGENT_MODEL_DEFAULT: "exowatt/luna:max",
			},
		});
		expect(result.text).toContain(`Resumed "api" (${THREAD_ID}) headless (pid 99) · ↯ fast in /tmp.`);
		// A tmux name may be another thread's now: never killed.
		expect(run.calls).toEqual([]);
		const resumed = stored()[0];
		expect(resumed).toMatchObject({ state: "running", backend: "headless", pid: 99, fast: true });
		expect(resumed.tmuxSession).toBeUndefined();
		expect(resumed.tmuxSocket).toBeUndefined();
		expect(resumed.launcher).toBeUndefined();
		expect(existsSync(join(launch, `${THREAD_ID}.sh`))).toBe(false);

		// A later close acts on the headless session only: no stale tab or tmux kill.
		hub.sessions = [summary({ sessionId: THREAD_ID, kind: "headless", overseer: MINE })];
		const closed = await m.call({ action: "close", target: "api" });
		expect(closed.text).not.toMatch(/tmux/);
		expect(run.calls).toEqual([]);
		hub.sessions = [];
		await m.call({ action: "resume", target: "api" });
		expect(hub.ops("session.resume")[1]).toMatchObject({ serviceTier: "fast" });
		expect(run.calls).toEqual([]);

		hub.sessions = [summary({ sessionId: THREAD_ID })];
		await expect(m.call({ action: "resume", target: "api" })).rejects.toThrow(/is live already/);
	});

	it("adopts a live session by name and watches it without old news", async () => {
		const { m } = await withThreads(
			[],
			[
				summary({ sessionId: OVERSEER, name: "boss" }),
				summary({
					sessionId: "0190dddd-1",
					name: "phone job",
					kind: "headless",
					lastError: "old error",
					status: "working",
					lastActivityAt: 5,
				}),
			],
		);
		await expect(m.call({ action: "adopt", target: "boss" })).rejects.toThrow(/No session "boss"/);
		const result = await m.call({ action: "adopt", target: "phone job", watch: { heartbeatMinutes: 10 } });
		expect(result.text).toContain(
			'Adopted "phone job" (0190dddd-1, headless, working) · watching: idle on · stall 15m · heartbeat 10m.',
		);
		expect(stored()[0]).toMatchObject({
			adopted: true,
			backend: "headless",
			notifiedError: "old error",
			notifiedStallAt: 5,
		});
	});

	it("changes watch settings for one or all threads", async () => {
		const { m } = await withThreads([record("api", THREAD_ID), record("web", "0190cccc-2")], []);
		const one = await m.call({ action: "watch", target: "api", watch: { onIdle: false, stallMinutes: 0 } });
		expect(one.text).toBe("Watch updated:\napi: idle off · stall off · heartbeat off");
		const all = await m.call({ action: "watch", target: "all", watch: { heartbeatMinutes: 5 } });
		expect(all.text).toBe(
			"Watch updated:\napi: idle off · stall off · heartbeat 5m\nweb: idle on · stall 15m · heartbeat 5m",
		);
		expect((await m.call({ action: "watch" })).text.startsWith("Watch settings:")).toBe(true);
	});

	it("lists the board, every hub session, and reads transcripts", async () => {
		const { hub, m } = await withThreads(
			[
				record("api", THREAD_ID, { model: "exowatt/luna", thinking: "max", createdAt: 1_000_000 - 120_000 }),
				record("gone", "0190cccc-2", { state: "exited" }),
				record("old", "0190eeee-3", { state: "closed" }),
			],
			[
				summary({
					sessionId: THREAD_ID,
					status: "working",
					lastActivityAt: 1_000_000 - 8_000,
					activity: { tool: "bash", summary: "npm test" },
					usage: { costUsd: 0.4231, contextPercent: 31.4 },
					model: { provider: "exowatt", id: "luna" },
					thinkingLevel: "max",
					overseer: { sessionId: OVERSEER, thread: "api" },
				}),
				summary({ sessionId: OVERSEER, name: "boss" }),
			],
		);
		const board = await m.call({ action: "list" });
		expect(board.text.split("\n")).toEqual([
			"NAME  ID        BACKEND   STATUS   HEALTH  MODEL             COST   CTX  AGE  QUIET",
			"api   0190bbbb  headless  working  ok      exowatt/luna:max  $0.42  31%  2m   8s",
			"  ⚒ bash npm test",
			"gone  0190cccc  headless  exited   exited  -                 -      -    16m  -",
			"(1 closed thread not shown; resume one by name or id)",
		]);
		const all = await m.call({ action: "list", all: true });
		expect(all.text).toContain("thread api");
		expect(all.text).toContain("(this overseer)");

		hub.handlers["session.snapshot"] = () => ({
			items: [{ id: "1", ts: Number.NaN, kind: "assistant", text: "working on it" }],
			hasMore: true,
			state: { status: "working", activity: { tool: "bash", summary: "npm test" } },
			summary: hub.sessions[0],
		});
		const read = await m.call({ action: "read", target: "api", limit: 5 });
		expect(hub.ops("session.snapshot")[0]).toMatchObject({ sessionId: THREAD_ID, limit: 5 });
		expect(read.text).toContain(`api (${THREAD_ID}) · working · exowatt/luna:max · ⚒ bash npm test · quiet 8s`);
		expect(read.text).toContain("assistant: working on it");

		hub.handlers["session.transcript"] = () => ({
			items: [{ id: "1", ts: Number.NaN, kind: "user", text: "hello" }],
			hasMore: false,
		});
		const old = await m.call({ action: "read", target: "old" });
		expect(hub.ops("session.transcript")[0]).toMatchObject({ sessionId: "0190eeee-3", limit: 20 });
		expect(old.text).toBe("old (0190eeee-3) · not live (stored transcript)\nuser: hello");
	});

	it("restores the registry on session_start and reports what changed while away", async () => {
		seed([
			record("api", THREAD_ID, { lastStatus: "working", pid: 5 }),
			record("web", "0190cccc-2", { lastStatus: "working", pid: 6 }),
		]);
		const hub = new FakeHub();
		hub.sessions = [summary({ sessionId: THREAD_ID, status: "idle", lastText: "finished while you were away" })];
		const m = await mount(hub);
		// session_start polls once; the batch goes out after the coalescing window.
		await new Promise((resolve) => setTimeout(resolve, 3_200));
		expect(m.sent).toHaveLength(1);
		const message = m.sent[0];
		expect(message.options).toEqual({ deliverAs: "followUp", triggerTurn: true });
		// Agent channel: wakes the overseer's model, never shown in its user's chat.
		expect(message.message).toMatchObject({ customType: OVERSEER_EVENT_TYPE, display: false });
		const content = String(message.message.content);
		expect(content.split("\n")[0]).toBe("[overseer] 2 thread updates");
		expect(content).toContain("── web · exited");
		expect(content).toContain("── api · idle");
		expect(content).toContain("finished while you were away");
		expect(stored().map((t) => t.state)).toEqual(["running", "exited"]);
	}, 10_000);

	it("/threads appends the board as a transcript entry", async () => {
		const { m } = await withThreads([record("api", THREAD_ID)], [summary({ sessionId: THREAD_ID })]);
		const command = m.extension.commands.get("threads")!;
		await command.handler("", m.ctx as never);
		expect(m.entries[0].type).toBe(OVERSEER_BOARD_ENTRY);
		expect(String((m.entries[0].data as { text: string }).text)).toMatch(/^NAME +ID/);
		expect(existsSync(registryPath(agentDir, OVERSEER))).toBe(true);
	});
});
