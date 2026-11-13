// Exowatt fork test: the built-in config-guard extension appends a `phi config check` verdict to
// write/edit/bash results that touched phi config. The checker itself is mocked: this file tests the
// wiring (gating, snapshots, appended text, never touching isError), not the checks.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConfigCheckResult, ConfigFinding, ConfigKind } from "../src/core/config-check.ts";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";

const checker = vi.hoisted(() => ({
	checkConfigPaths: vi.fn(),
	classifyConfigPath: vi.fn(),
	formatConfigCheck: vi.fn(),
}));

vi.mock("../src/core/config-check.ts", () => ({
	checkConfig: vi.fn(),
	checkConfigPaths: checker.checkConfigPaths,
	classifyConfigPath: checker.classifyConfigPath,
	formatConfigCheck: checker.formatConfigCheck,
}));

import configGuardExtension, {
	__testing,
	changedConfigFiles,
	literalSkillPaths,
	SHELL_CONFIG_GATE,
	snapshotConfig,
} from "../src/extensions/config-guard/index.ts";

let root: string;
let agentDir: string;
let cwd: string;

function clean(paths: string[], kind: ConfigKind = "skill"): ConfigCheckResult {
	return { findings: [], checked: paths.map((path) => ({ kind, path })), errorCount: 0, warningCount: 0 };
}

function withFindings(paths: string[], findings: ConfigFinding[]): ConfigCheckResult {
	const errorCount = findings.filter((finding) => finding.severity === "error").length;
	return {
		findings,
		checked: paths.map((path) => ({ kind: "skill" as const, path })),
		errorCount,
		warningCount: findings.length - errorCount,
	};
}

/** Pure-path stand-in for the real classifier: enough for these fixtures. */
function fakeClassify(path: string): ConfigKind | undefined {
	if (path.endsWith("SKILL.md")) return "skill";
	if (path.endsWith("settings.json")) return "settings";
	return undefined;
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "phi-config-guard-"));
	agentDir = join(root, "agent");
	cwd = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	vi.stubEnv("PHI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("PHI_CONFIG_GUARD", "");
	checker.classifyConfigPath.mockReset().mockImplementation(fakeClassify);
	checker.checkConfigPaths.mockReset().mockImplementation(async (paths: string[]) => clean(paths));
	checker.formatConfigCheck
		.mockReset()
		.mockImplementation((result: ConfigCheckResult) =>
			result.findings.map((finding) => `  ${finding.severity}: ${finding.message}`).join("\n"),
		);
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

type Handler = (event: unknown, ctx: unknown) => unknown;

async function setup() {
	const extension = await loadExtensionFromFactory(
		configGuardExtension,
		cwd,
		createEventBus(),
		createExtensionRuntime(),
		"<inline:config-guard>",
	);
	const handlers = extension.handlers as Map<string, Handler[]>;
	const ctx = { cwd } as never;
	const emit = async (name: string, event: unknown) => {
		let last: unknown;
		for (const handler of handlers.get(name) ?? []) last = await handler(event, ctx);
		return last;
	};
	const original = [{ type: "text", text: "Successfully wrote 42 bytes" }];
	const toolResult = (
		toolName: string,
		input: Record<string, unknown>,
		options: { toolCallId?: string; isError?: boolean; parentToolCallId?: string } = {},
	) =>
		emit("tool_result", {
			type: "tool_result",
			toolName,
			toolCallId: options.toolCallId ?? "call-1",
			...(options.parentToolCallId ? { parentToolCallId: options.parentToolCallId } : {}),
			input,
			content: original,
			details: undefined,
			isError: options.isError ?? false,
		}) as Promise<{ content?: Array<{ type: string; text?: string }>; isError?: boolean } | undefined>;
	const toolCall = (toolName: string, input: Record<string, unknown>, toolCallId = "call-1") =>
		emit("tool_call", { type: "tool_call", toolName, toolCallId, input });
	return { handlers, emit, toolResult, toolCall, original };
}

function appended(result: { content?: Array<{ type: string; text?: string }> } | undefined): string {
	expect(result?.content).toBeDefined();
	const content = result?.content ?? [];
	return content[content.length - 1]?.text ?? "";
}

describe("config-guard: write/edit", () => {
	it("appends a clean verdict after the original content", async () => {
		const { toolResult, original } = await setup();
		const skill = join(cwd, "skills", "review", "SKILL.md");

		const result = await toolResult("write", { path: "skills/review/SKILL.md", content: "x" });

		expect(checker.checkConfigPaths).toHaveBeenCalledWith(
			[skill],
			expect.objectContaining({ cwd, agentDir: expect.any(String) }),
		);
		expect(result?.content?.slice(0, 1)).toEqual(original);
		expect(result?.content).toHaveLength(2);
		expect(appended(result)).toBe(`✓ phi config check: skill ok (${skill})`);
		expect(result?.isError).toBeUndefined();
	});

	it("appends the findings and the fix instruction for a broken skill", async () => {
		const { toolResult, original } = await setup();
		const skill = join(cwd, "SKILL.md");
		checker.checkConfigPaths.mockResolvedValueOnce(
			withFindings(
				[skill],
				[
					{
						severity: "error",
						kind: "skill",
						path: skill,
						line: 2,
						message: "description exceeds 1024 characters (1036)",
					},
				],
			),
		);

		const result = await toolResult("edit", { path: skill, edits: [] });

		expect(result?.content?.[0]).toEqual(original[0]);
		const text = appended(result);
		expect(text.split("\n")).toEqual([
			`✗ phi config check: 1 error in ${skill}`,
			"  error: description exceeds 1024 characters (1036)",
			`phi will flag this at startup (a broken skill is skipped). Fix it now, then re-run: phi config check ${skill}`,
		]);
		expect(checker.formatConfigCheck).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ verdict: false, summary: false }),
		);
		expect(result?.isError).toBeUndefined();
	});

	it("marks warnings-only results with !", async () => {
		const { toolResult } = await setup();
		const skill = join(cwd, "SKILL.md");
		checker.checkConfigPaths.mockResolvedValueOnce(
			withFindings([skill], [{ severity: "warning", kind: "skill", path: skill, message: "name mismatch" }]),
		);

		const text = appended(await toolResult("write", { path: skill, content: "x" }));

		expect(text.startsWith(`! phi config check: 1 warning in ${skill}`)).toBe(true);
		expect(text).toContain("Fix it now, then re-run: phi config check");
	});

	it("leaves non-config paths untouched without calling the checker", async () => {
		const { toolResult } = await setup();
		expect(await toolResult("write", { path: "src/index.ts", content: "x" })).toBeUndefined();
		expect(checker.checkConfigPaths).not.toHaveBeenCalled();
	});

	it("leaves failed write/edit results untouched", async () => {
		const { toolResult } = await setup();
		expect(await toolResult("edit", { path: "SKILL.md" }, { isError: true })).toBeUndefined();
		expect(checker.classifyConfigPath).not.toHaveBeenCalled();
		expect(checker.checkConfigPaths).not.toHaveBeenCalled();
	});

	it("handles nested (codemode) calls the same way", async () => {
		const { toolResult } = await setup();
		const result = await toolResult("write", { path: "SKILL.md" }, { toolCallId: "p/1", parentToolCallId: "p" });
		expect(appended(result)).toContain("✓ phi config check: skill ok");
	});

	it("swallows checker crashes and appends nothing", async () => {
		const { toolResult } = await setup();
		checker.checkConfigPaths.mockRejectedValueOnce(new Error("boom"));
		expect(await toolResult("write", { path: "SKILL.md" })).toBeUndefined();

		checker.classifyConfigPath.mockImplementationOnce(() => {
			throw new Error("not implemented");
		});
		expect(await toolResult("write", { path: "SKILL.md" })).toBeUndefined();
	});

	it("does nothing when PHI_CONFIG_GUARD=0", async () => {
		vi.stubEnv("PHI_CONFIG_GUARD", "0");
		const { handlers, toolResult } = await setup();
		expect(handlers.size).toBe(0);
		expect(await toolResult("write", { path: "SKILL.md" })).toBeUndefined();
		expect(checker.checkConfigPaths).not.toHaveBeenCalled();
	});
});

describe("config-guard: shell gate", () => {
	it("matches commands that may touch config and skips the rest", () => {
		for (const command of [
			"sed -i 's/a/b/' ~/.pi/agent/settings.json",
			"cat > skills/x/SKILL.md <<EOF",
			"cp -r foo ~/.pi/agent/skills/foo",
			"jq . models.json",
			"ls ~/.pi/agent/hub/bundles",
			"vim mcp.json keybindings.json",
		]) {
			expect(SHELL_CONFIG_GATE.test(command), command).toBe(true);
		}
		for (const command of ["npm test", "git status", "ls -la src", "cat README.md"]) {
			expect(SHELL_CONFIG_GATE.test(command), command).toBe(false);
		}
	});

	it("extracts literal SKILL.md paths", () => {
		expect(literalSkillPaths("python fix.py /tmp/a/SKILL.md 'rel/SKILL.md' ~/x/SKILL.md", "/w")).toEqual([
			"/tmp/a/SKILL.md",
			"/w/rel/SKILL.md",
			join(homedir(), "x", "SKILL.md"),
		]);
		expect(literalSkillPaths(`cat $HOME/a/SKILL.md \${HOME}/b/SKILL.md SKILL.md.bak`, "/w")).toEqual([
			join(homedir(), "a", "SKILL.md"),
			join(homedir(), "b", "SKILL.md"),
		]);
	});

	it("does not snapshot or check when the command does not match", async () => {
		const { toolCall, toolResult } = await setup();
		await toolCall("bash", { command: "npm test" });
		expect(__testing.pendingSnapshotCount()).toBe(0);
		expect(await toolResult("bash", { command: "npm test" })).toBeUndefined();
		expect(checker.checkConfigPaths).not.toHaveBeenCalled();
	});

	it("checks a SKILL.md the command changed and reports findings", async () => {
		const skillDir = join(agentDir, "skills", "review");
		mkdirSync(skillDir, { recursive: true });
		const skill = join(skillDir, "SKILL.md");
		const untouched = join(agentDir, "skills", "other", "SKILL.md");
		mkdirSync(join(agentDir, "skills", "other"), { recursive: true });
		writeFileSync(skill, "---\ndescription: ok\n---\n");
		writeFileSync(untouched, "---\ndescription: ok\n---\n");
		const command = `sed -i 's/ok/bad: value/' ${skill}`;
		const { toolCall, toolResult, original } = await setup();

		await toolCall("bash", { command }, "bash-1");
		expect(__testing.pendingSnapshotCount()).toBe(1);
		// The command runs: a different size and an mtime in the past (mtime alone can tie).
		writeFileSync(skill, "---\ndescription: bad: value\n---\n");
		utimesSync(skill, new Date(2000, 0, 1), new Date(2000, 0, 1));
		checker.checkConfigPaths.mockResolvedValueOnce(
			withFindings(
				[skill],
				[{ severity: "error", kind: "skill", path: skill, line: 2, message: "invalid YAML frontmatter" }],
			),
		);

		const result = await toolResult("bash", { command }, { toolCallId: "bash-1" });

		expect(checker.checkConfigPaths).toHaveBeenCalledTimes(1);
		expect(checker.checkConfigPaths.mock.calls[0][0]).toEqual([skill]);
		expect(result?.content?.[0]).toEqual(original[0]);
		const text = appended(result);
		expect(text).toContain(`✗ phi config check: 1 error in ${skill}`);
		expect(text).toContain("invalid YAML frontmatter");
		expect(__testing.pendingSnapshotCount()).toBe(0);
	});

	it("reports new config files and checks them even when the bash call failed", async () => {
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		const command = "echo '{}' > .pi/settings.json && false";
		const { toolCall, toolResult } = await setup();
		await toolCall("bash", { command });
		writeFileSync(join(cwd, ".pi", "settings.json"), "{}");

		const result = await toolResult("bash", { command }, { isError: true });

		expect(checker.checkConfigPaths.mock.calls[0][0]).toEqual([join(cwd, ".pi", "settings.json")]);
		expect(appended(result)).toContain("phi config check");
		expect(result?.isError).toBeUndefined();
	});

	it("appends nothing when no config file changed, and cleans up the snapshot", async () => {
		const { toolCall, toolResult } = await setup();
		await toolCall("bash", { command: "cat ~/.pi/agent/settings.json" });
		expect(__testing.pendingSnapshotCount()).toBe(1);
		expect(await toolResult("bash", { command: "cat ~/.pi/agent/settings.json" })).toBeUndefined();
		expect(checker.checkConfigPaths).not.toHaveBeenCalled();
		expect(__testing.pendingSnapshotCount()).toBe(0);
	});

	it("drops snapshots of calls whose result never arrives", async () => {
		const { toolCall, emit } = await setup();
		await toolCall("bash", { command: "cat ~/.pi/agent/settings.json" }, "blocked");
		await toolCall("bash", { command: "cat ~/.pi/agent/settings.json" }, "aborted");
		expect(__testing.pendingSnapshotCount()).toBe(2);
		await emit("tool_execution_end", { type: "tool_execution_end", toolCallId: "blocked", toolName: "bash" });
		expect(__testing.pendingSnapshotCount()).toBe(1);
		await emit("agent_end", { type: "agent_end", messages: [] });
		expect(__testing.pendingSnapshotCount()).toBe(0);
	});

	it("cleans up the snapshot when the check crashes", async () => {
		const skillDir = join(agentDir, "skills", "x");
		mkdirSync(skillDir, { recursive: true });
		const { toolCall, toolResult } = await setup();
		await toolCall("bash", { command: "touch ~/.pi/agent/skills/x/SKILL.md" });
		writeFileSync(join(skillDir, "SKILL.md"), "x");
		checker.checkConfigPaths.mockRejectedValueOnce(new Error("boom"));
		expect(await toolResult("bash", { command: "touch ~/.pi/agent/skills/x/SKILL.md" })).toBeUndefined();
		expect(__testing.pendingSnapshotCount()).toBe(0);
	});
});

describe("config-guard: snapshots", () => {
	it("fingerprints skills, prompts, themes, top-level config and the bundle store, skipping noise", async () => {
		const files = [
			join(agentDir, "settings.json"),
			join(agentDir, "skills", "a", "SKILL.md"),
			join(agentDir, "skills", "flat.md"),
			join(agentDir, "prompts", "p.md"),
			join(agentDir, "themes", "t.json"),
			join(agentDir, "hub", "bundles", "o", "s", "v1", "skills", "b", "SKILL.md"),
			join(agentDir, "hub", "bundles", "o", "s", "v1", "models", "models.json"),
			join(cwd, ".pi", "skills", "c", "SKILL.md"),
		];
		const ignored = [
			join(agentDir, "skills", "a", "notes.md"),
			join(agentDir, "skills", "node_modules", "x", "SKILL.md"),
			join(agentDir, "skills", ".hidden", "SKILL.md"),
			join(agentDir, "hub", "bundles", "o", "s", "v1", "extensions", "index.ts"),
		];
		for (const file of [...files, ...ignored]) {
			mkdirSync(join(file, ".."), { recursive: true });
			writeFileSync(file, "x");
		}

		const snapshot = await snapshotConfig({ cwd, agentDir, maxMs: 5000 });

		expect([...snapshot.files.keys()].sort()).toEqual([...files].sort());
		expect(snapshot.truncated).toBe(false);
	});

	it("follows symlinked skill directories", async () => {
		const authored = join(root, "repo", "my-skill");
		mkdirSync(authored, { recursive: true });
		writeFileSync(join(authored, "SKILL.md"), "x");
		mkdirSync(join(agentDir, "skills"), { recursive: true });
		symlinkSync(authored, join(agentDir, "skills", "my-skill"));

		const snapshot = await snapshotConfig({ cwd, agentDir, maxMs: 5000 });

		expect([...snapshot.files.keys()]).toEqual([join(agentDir, "skills", "my-skill", "SKILL.md")]);
	});

	it("stops at the entry cap and reports a truncated walk", async () => {
		const dir = join(agentDir, "prompts");
		mkdirSync(dir, { recursive: true });
		for (let i = 0; i < 5010; i++) writeFileSync(join(dir, `p${i}.md`), "");

		const snapshot = await snapshotConfig({ cwd, agentDir, maxMs: 10_000 });

		expect(snapshot.truncated).toBe(true);
		expect(snapshot.files.size).toBeLessThanOrEqual(5000);
	});

	it("ignores deletions and treats unreached files as unknown after a truncated walk", () => {
		const before = { files: new Map([["/a", "1:1"]]), truncated: true, literal: new Set<string>(["/lit"]) };
		const after = {
			files: new Map([
				["/b", "1:1"],
				["/lit", "2:2"],
			]),
			truncated: false,
			literal: new Set<string>(),
		};
		expect(changedConfigFiles(before, after)).toEqual(["/lit"]);
	});
});
