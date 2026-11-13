/**
 * The config guard against the REAL checker (config-guard.test.ts mocks it): the two hub skill bugs that
 * reached every machine on 2026-11-13 must be flagged in the same tool result that wrote them.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import configGuardExtension from "../src/extensions/config-guard/index.ts";

let root: string;
let agentDir: string;
let cwd: string;

const YAML_BUG =
	'---\nname: yaml-bug\ndescription: Turns a TUI into a web page ("local web"): one script builds a self-contained HTML file.\n---\n\nbody\n';
const LONG_DESCRIPTION = `---\nname: long-desc\ndescription: ${"word ".repeat(207).trim()}\n---\n\nbody\n`;
const GOOD = "---\nname: good\ndescription: A fine skill.\n---\n\nbody\n";

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "phi-config-guard-real-"));
	agentDir = join(root, "agent");
	cwd = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	vi.stubEnv("PHI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("PHI_CONFIG_GUARD", "");
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

type Handler = (event: unknown, ctx: unknown) => unknown;
type Result = { content?: Array<{ type: string; text?: string }>; isError?: boolean } | undefined;

async function guard() {
	const extension = await loadExtensionFromFactory(
		configGuardExtension,
		cwd,
		createEventBus(),
		createExtensionRuntime(),
		"<inline:config-guard>",
	);
	const handlers = extension.handlers as Map<string, Handler[]>;
	const emit = async (name: string, event: unknown) => {
		let last: unknown;
		for (const handler of handlers.get(name) ?? []) last = await handler(event, { cwd });
		return last;
	};
	const result = (toolName: string, input: Record<string, unknown>, toolCallId = "call-1") =>
		emit("tool_result", {
			type: "tool_result",
			toolName,
			toolCallId,
			input,
			content: [{ type: "text", text: "ok" }],
			details: undefined,
			isError: false,
		}) as Promise<Result>;
	const call = (toolName: string, input: Record<string, unknown>, toolCallId = "call-1") =>
		emit("tool_call", { type: "tool_call", toolName, toolCallId, input });
	return { result, call };
}

function lastText(result: Result): string {
	const content = result?.content ?? [];
	return content[content.length - 1]?.text ?? "";
}

function writeSkill(name: string, body: string): string {
	const dir = join(agentDir, "skills", name);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "SKILL.md");
	writeFileSync(path, body);
	return path;
}

describe("config-guard with the real checker", () => {
	it("flags the YAML ': ' bug in the write result", async () => {
		const { result } = await guard();
		const path = writeSkill("yaml-bug", YAML_BUG);
		const text = lastText(await result("write", { path, content: YAML_BUG }));
		expect(text).toContain("✗ phi config check: 1 error");
		expect(text).toContain("Nested mappings are not allowed in compact mappings");
		expect(text).toContain(`phi config check ${path}`);
	});

	it("flags a description over 1024 characters in the edit result", async () => {
		const { result } = await guard();
		const path = writeSkill("long-desc", LONG_DESCRIPTION);
		const text = lastText(await result("edit", { path, edits: [] }));
		expect(text).toContain("✗ phi config check: 1 error");
		expect(text).toMatch(/description exceeds 1024 characters \(\d+\)/);
	});

	it("says ok for a clean skill and leaves non-config files alone", async () => {
		const { result } = await guard();
		const path = writeSkill("good", GOOD);
		expect(lastText(await result("write", { path, content: GOOD }))).toContain("✓ phi config check: skill ok");
		const other = join(cwd, "notes.txt");
		writeFileSync(other, "x");
		expect(await result("write", { path: other, content: "x" })).toBeUndefined();
	});

	it("flags a skill broken by a bash command, and stays quiet when bash deletes one", async () => {
		const { result, call } = await guard();
		const path = writeSkill("good", GOOD);
		await call("bash", { command: `sed -i '' 's/A fine/"x": y/' ${path}` }, "b1");
		writeFileSync(path, GOOD.replace("A fine skill.", '"local web"): broken'));
		expect(lastText(await result("bash", { command: `sed ${path}` }, "b1"))).toContain("✗ phi config check");

		await call("bash", { command: `rm -rf ${join(agentDir, "skills", "good")}` }, "b2");
		rmSync(join(agentDir, "skills", "good"), { recursive: true, force: true });
		expect(await result("bash", { command: "rm" }, "b2")).toBeUndefined();
	});
});
