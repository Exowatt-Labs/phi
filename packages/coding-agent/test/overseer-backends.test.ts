import { spawnSync } from "node:child_process";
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
import { ENV_AGENT_DIR } from "../src/config.ts";
import {
	buildLauncherScript,
	carriedEnv,
	closeTmuxSession,
	createTmuxSession,
	defaultRunner,
	OVERSEER_TMUX_SOCKET,
	removeLaunchFiles,
	selectBackend,
	shQuote,
	tmuxClientEnv,
	tmuxCommand,
	tmuxSessionName,
	tmuxSocketArgs,
	writeLaunchFiles,
} from "../src/extensions/overseer/backends.ts";
import { fakeRunner } from "./overseer-helpers.ts";

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "phi-overseer-backends-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const NASTY_NAME = `it's "x" $(touch PWNED) \`id\`; rm -rf ~ & echo`;

describe("overseer launcher", () => {
	it("single-quotes any word for sh", () => {
		for (const word of ["plain", "it's", "a b", "$(id)", "`id`", "line1\nline2", "", "'", "\\", "--flag"]) {
			const result = spawnSync("sh", ["-c", `printf '%s' ${shQuote(word)}`], { encoding: "utf8" });
			expect(result.stdout).toBe(word);
		}
		expect(() => shQuote("a\0b")).toThrow(/NUL/);
	});

	it("runs phi with exact args and env, never evaluating user text", () => {
		const work = join(dir, `work dir 'q' $HOME`);
		mkdirSync(work);
		const agentDir = join(dir, "agent");
		const dump = join(dir, "dump.cjs");
		writeFileSync(
			dump,
			`require("node:fs").writeFileSync(process.env.DUMP_FILE, JSON.stringify({argv: process.argv.slice(2), cwd: process.cwd(), env: Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(PI_|PHI_|KEEP_)/.test(k)))}));`,
		);
		const marker = join(dir, "PWNED");
		const prompt = `-starts with a dash\nline "two" with 'quotes'\n$(touch ${marker}) and \`touch ${marker}\` and $HOME\n\n`;
		const files = writeLaunchFiles(
			agentDir,
			{
				sessionId: "0190bbbb-1111-7000-8000-000000000001",
				name: NASTY_NAME,
				cwd: work,
				invocation: { command: process.execPath, args: [dump] },
				model: "exowatt/luna",
				thinking: "max",
				env: {
					PHI_OVERSEER_SESSION_ID: "0190aaaa-0000-7000-8000-00000000beef",
					PHI_OVERSEER_NAME: "boss's $(id)",
					PHI_OVERSEER_THREAD: NASTY_NAME,
					PHI_SUBAGENT_MODEL_DEFAULT: "exowatt/luna:max",
				},
			},
			prompt,
			"extra 'system' text $(id)",
		);
		expect(statSync(join(agentDir, "overseer", "launch")).mode & 0o777).toBe(0o700);
		expect(statSync(files.launcher).mode & 0o777).toBe(0o700);
		expect(statSync(files.promptFile).mode & 0o777).toBe(0o600);
		expect(statSync(files.appendSystemPromptFile!).mode & 0o777).toBe(0o600);
		expect(readFileSync(files.launcher, "utf8")).not.toContain('line "two"');

		const out = join(dir, "out.json");
		const result = spawnSync("sh", [files.launcher], {
			encoding: "utf8",
			env: {
				PATH: process.env.PATH,
				DUMP_FILE: out,
				KEEP_ME: "1",
				PI_SESSION_ID: "parent",
				PI_SESSION_FILE: "/parent.jsonl",
				PI_SUBAGENT_ID: "child",
				PI_SUBAGENT_WORKER_CAP: "4",
				PI_PROVIDER: "p",
				PI_MODEL: "m",
				PI_REASONING_LEVEL: "high",
				PHI_REMOTE: "0",
				PHI_REMOTE_SPAWN_ID: "spawn",
				PHI_OVERSEER_SESSION_ID: "stale",
				PHI_SUBAGENT_MODEL_ALLOW: "stale/*",
				PI_TUI_MODE: "stale",
			},
		});
		expect(result.status).toBe(0);
		const dumped = JSON.parse(readFileSync(out, "utf8")) as {
			argv: string[];
			cwd: string;
			env: Record<string, string>;
		};
		expect(dumped.argv).toEqual([
			"--session-id",
			"0190bbbb-1111-7000-8000-000000000001",
			"--model",
			"exowatt/luna",
			"--thinking",
			"max",
			"--name",
			NASTY_NAME,
			"--append-system-prompt",
			files.appendSystemPromptFile,
			"--",
			// $(cat) drops trailing newlines only.
			prompt.replace(/\n+$/, ""),
		]);
		expect(dumped.cwd).toBe(realpathSync(work));
		expect(dumped.env).toEqual({
			KEEP_ME: "1",
			PHI_OVERSEER_SESSION_ID: "0190aaaa-0000-7000-8000-00000000beef",
			PHI_OVERSEER_NAME: "boss's $(id)",
			PHI_OVERSEER_THREAD: NASTY_NAME,
			PHI_SUBAGENT_MODEL_DEFAULT: "exowatt/luna:max",
			// tmux threads always run phi's own terminal UI.
			PI_TUI_MODE: "1",
		});
		expect(existsSync(marker)).toBe(false);
		expect(existsSync(join(work, "PWNED"))).toBe(false);

		removeLaunchFiles(agentDir, "0190bbbb-1111-7000-8000-000000000001");
		expect(existsSync(files.launcher)).toBe(false);
		expect(existsSync(files.promptFile)).toBe(false);
	});

	it("exports the overseer's hub, agent and session dir overrides so the thread joins the same hub", () => {
		const agentDir = join(dir, "agent");
		const dump = join(dir, "dump.cjs");
		writeFileSync(
			dump,
			`require("node:fs").writeFileSync(process.env.DUMP_FILE, JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(PI_|PHI_)/.test(k)))));`,
		);
		const hostEnv = {
			PI_REMOTE_DIR: "/tmp/test hub 'x'",
			[ENV_AGENT_DIR]: agentDir,
			PI_CODING_AGENT_SESSION_DIR: "~/sessions",
			PI_SESSION_ID: "overseer-own",
			UNRELATED: "no",
		};
		expect(carriedEnv({ PI_REMOTE_DIR: "rel/hub", PI_CODING_AGENT_DIR: "  " })).toEqual({
			PI_REMOTE_DIR: join(process.cwd(), "rel/hub"),
		});
		const files = writeLaunchFiles(
			agentDir,
			{
				sessionId: "s-carry",
				name: "n",
				cwd: dir,
				invocation: { command: process.execPath, args: [dump] },
				env: { PHI_OVERSEER_SESSION_ID: "ovs" },
				hostEnv,
			},
			"go",
		);
		const out = join(dir, "carry.json");
		// The tmux server's own environment has no overrides, or other ones.
		const result = spawnSync("sh", [files.launcher], {
			encoding: "utf8",
			env: { PATH: process.env.PATH, DUMP_FILE: out, PI_REMOTE_DIR: "/real/hub" },
		});
		expect(result.status).toBe(0);
		expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({
			PI_REMOTE_DIR: "/tmp/test hub 'x'",
			[ENV_AGENT_DIR]: agentDir,
			PI_CODING_AGENT_SESSION_DIR: "~/sessions",
			PHI_OVERSEER_SESSION_ID: "ovs",
			PI_TUI_MODE: "1",
		});
		// Without overrides in the overseer's env, only the terminal-mode flag is exported.
		const plain = buildLauncherScript({
			sessionId: "s",
			name: "n",
			cwd: dir,
			invocation: { command: "phi", args: [] },
			env: {},
			hostEnv: { HOME: "/h" },
			promptFile: "/p",
		});
		expect(plain.split("\n").filter((line) => line.startsWith("export "))).toEqual(["export PI_TUI_MODE='1'"]);
	});

	it("keeps a prompt that starts with @ a message, and omits optional flags", () => {
		const files = writeLaunchFiles(
			join(dir, "agent"),
			{ sessionId: "s1", name: "n", cwd: dir, invocation: { command: "/bin/phi", args: ["--x"] }, env: {} },
			"@src/app.ts explain",
		);
		expect(readFileSync(files.promptFile, "utf8")).toBe(" @src/app.ts explain");
		const script = readFileSync(files.launcher, "utf8");
		expect(script).toContain(
			`exec '/bin/phi' '--x' '--session-id' 's1' '--name' 'n' -- "$(cat '${files.promptFile}')"`,
		);
		expect(script).not.toContain("--model");
		expect(script).not.toContain("--append-system-prompt");
		expect(script).not.toContain("--service-tier");
		expect(() =>
			buildLauncherScript({
				sessionId: "s",
				name: "n",
				cwd: dir,
				invocation: { command: "phi", args: [] },
				env: { "BAD NAME": "x" },
				promptFile: "/p",
			}),
		).toThrow(/Invalid environment variable name/);
	});

	it("starts a fast thread with --service-tier fast; the default tier adds no flag", () => {
		const spec = {
			sessionId: "s",
			name: "n",
			cwd: dir,
			invocation: { command: "/bin/phi", args: [] },
			model: "anthropic/claude-opus-5-5",
			env: {},
			promptFile: "/p",
		};
		expect(buildLauncherScript({ ...spec, serviceTier: "fast" })).toContain(
			`exec '/bin/phi' '--session-id' 's' '--model' 'anthropic/claude-opus-5-5' '--service-tier' 'fast' '--name' 'n' -- "$(cat '/p')"`,
		);
		for (const serviceTier of ["default", undefined] as const) {
			expect(buildLauncherScript({ ...spec, serviceTier })).not.toContain("--service-tier");
		}
	});
});

describe("overseer backend selection", () => {
	const which = (available: string[]) => (command: string) =>
		available.includes(command) ? `/bin/${command}` : undefined;

	it("auto (or none) is always headless, whatever the machine has", () => {
		// A terminal app's CLI and tmux on PATH, phi running inside that app: still headless.
		const everything = which(["forca", "tmux", "screen"]);
		for (const requested of ["auto", undefined]) {
			expect(selectBackend(requested, { which: everything })).toEqual({ backend: "headless" });
		}
		const insideApp = { env: { PHI_CLIENT: "forca", TMUX: "/tmp/tmux-1000/default,1,0" }, which: everything };
		expect(selectBackend("auto", insideApp)).toEqual({ backend: "headless" });
		// The retired terminal-tab backend is not a choice any more.
		expect(() => selectBackend("forca", insideApp)).toThrow(
			'Unknown backend "forca". Use auto, headless, tmux (auto = headless).',
		);
	});

	it("tmux only when asked for, and it must be on PATH", () => {
		expect(selectBackend("headless", { which: which(["tmux"]) })).toEqual({ backend: "headless" });
		expect(() => selectBackend("tmux", { which: which([]) })).toThrow(/tmux is not on PATH/);
		expect(selectBackend("tmux", { which: which(["tmux"]) })).toEqual({ backend: "tmux" });
		expect(() => selectBackend("screen", { which: which(["screen"]) })).toThrow(/Unknown backend/);
	});
});

describe("overseer terminals", () => {
	it("creates a detached tmux session on the private server, retrying a duplicate name once", async () => {
		expect(tmuxSessionName("API: v2.fix")).toBe("phi-API-v2-fix");
		expect(tmuxSessionName("§§§")).toBe("phi-thread");
		const run = fakeRunner([
			{ match: (c) => c.args[5] === "phi-api", result: { code: 1, stderr: "duplicate session: phi-api" } },
		]);
		const saved = { TMUX: process.env.TMUX, TMUX_PANE: process.env.TMUX_PANE };
		// Inside a devbox shell: the thread must not land on that shell's tmux server.
		process.env.TMUX = "/tmp/tmux-1000/devbox-01ff033d051e,4242,3";
		process.env.TMUX_PANE = "%7";
		try {
			const session = await createTmuxSession(run, {
				name: "api",
				sessionId: "0190-abcdef123456",
				cwd: "/w",
				launcher: "/l.sh",
			});
			expect(session).toBe("phi-api-123456");
		} finally {
			for (const [key, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
		expect(OVERSEER_TMUX_SOCKET).toBe("phi-overseer");
		expect(run.calls.map((c) => [c.command, ...c.args])).toEqual([
			["tmux", "-L", "phi-overseer", "new-session", "-d", "-s", "phi-api", "-c", "/w", "sh '/l.sh'"],
			["tmux", "-L", "phi-overseer", "new-session", "-d", "-s", "phi-api-123456", "-c", "/w", "sh '/l.sh'"],
		]);
		for (const call of run.calls) {
			expect(call.options?.env?.TMUX).toBeUndefined();
			expect(call.options?.env?.TMUX_PANE).toBeUndefined();
		}
	});

	it("addresses a thread's tmux server by -L name, -S path, or not at all (legacy records)", () => {
		expect(tmuxSocketArgs("phi-overseer")).toEqual(["-L", "phi-overseer"]);
		expect(tmuxSocketArgs("/tmp/tmux-1000/phi-overseer")).toEqual(["-S", "/tmp/tmux-1000/phi-overseer"]);
		expect(tmuxSocketArgs(undefined)).toEqual([]);
		expect(tmuxCommand("phi-overseer")).toBe("tmux -L phi-overseer");
		expect(tmuxCommand("/tmp/my dir/s")).toBe("tmux -S '/tmp/my dir/s'");
		expect(tmuxCommand(undefined)).toBe("tmux");
		expect(tmuxClientEnv({ TMUX: "x", TMUX_PANE: "%1", PHI_NO_OPTMEM: "1", A: "b" }, "phi-overseer")).toEqual({
			A: "b",
		});
		expect(tmuxClientEnv({ TMUX: "x", PHI_NO_OPTMEM: "1" }, undefined)).toEqual({ TMUX: "x" });
	});

	it("closes tmux sessions", async () => {
		const run = fakeRunner();
		expect(await closeTmuxSession(run, "phi-api")).toEqual({ ok: true });
		expect(await closeTmuxSession(run, "phi-new", "phi-overseer")).toEqual({ ok: true });
		expect(run.calls.map((c) => [c.command, ...c.args])).toEqual([
			["tmux", "kill-session", "-t", "=phi-api"],
			["tmux", "-L", "phi-overseer", "kill-session", "-t", "=phi-new"],
		]);
		// Already gone (the launcher exec'd phi, which exited): closed, not a failure.
		for (const stderr of [
			"can't find session: phi-x",
			"no server running on /tmp/tmux-1001/default",
			"error connecting to /tmp/tmux-1001/default (No such file or directory)",
		]) {
			const gone = fakeRunner([{ match: () => true, result: { code: 1, stderr } }]);
			expect(await closeTmuxSession(gone, "phi-x")).toEqual({ ok: true, gone: true });
		}
		const failing = fakeRunner([{ match: () => true, result: { code: 1, stderr: "permission denied" } }]);
		expect(await closeTmuxSession(failing, "phi-x")).toEqual({ ok: false, detail: "permission denied" });
	});

	it("the default runner never throws and reports failures", async () => {
		expect(await defaultRunner("sh", ["-c", "printf ok"])).toEqual({ code: 0, stdout: "ok", stderr: "" });
		expect((await defaultRunner("sh", ["-c", "echo bad >&2; exit 3"])).code).toBe(3);
		expect((await defaultRunner("/nonexistent/binary-xyz", [])).error).toBe("ENOENT");
		expect((await defaultRunner("sh", ["-c", "sleep 5"], { timeoutMs: 100 })).error).toMatch(/timed out/);
	});
});
