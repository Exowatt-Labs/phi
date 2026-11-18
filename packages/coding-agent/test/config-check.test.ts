import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONFIG_CHECK_EXIT, runConfigCheckCommand } from "../src/cli/config-check-command.ts";
import {
	type ConfigCheckResult,
	type ConfigFinding,
	checkConfig,
	checkConfigPaths,
	classifyConfigPath,
	formatConfigCheck,
} from "../src/core/config-check.ts";

let root: string;
let home: string;
let agentDir: string;
let cwd: string;

function write(path: string, content: string, mode?: number): string {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
	if (mode !== undefined) chmodSync(path, mode);
	return path;
}

function skill(dir: string, name: string, description = `The ${name} skill does a thing.`): string {
	return write(join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`);
}

function errors(result: ConfigCheckResult): ConfigFinding[] {
	return result.findings.filter((finding) => finding.severity === "error");
}

function warnings(result: ConfigCheckResult): ConfigFinding[] {
	return result.findings.filter((finding) => finding.severity === "warning");
}

const options = () => ({ cwd, agentDir });

// The real-world inline-display bug: an unquoted `: ` inside the description.
const YAML_BUG_SKILL = `---
name: inline-display
description: Show a one-off TUI. For turning such a TUI into a web page ("local web"): one script builds a self-contained HTML file.
---

# Inline display
`;

// The real-world over-long description bug.
const LONG_DESCRIPTION_SKILL = `---
name: too-long
description: ${"x".repeat(1036)}
---

# Too long
`;

beforeEach(() => {
	// realpath: macOS tmpdir is a symlink, and phi compares paths as given.
	root = realpathSync(mkdtempSync(join(tmpdir(), "phi-config-check-")));
	home = join(root, "home");
	agentDir = join(home, ".pi", "agent");
	cwd = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	// Keep the real ~/.agents/skills and any PHI_MCP_CONFIG out of the scan.
	vi.stubEnv("HOME", home);
	vi.stubEnv("PHI_MCP_CONFIG", undefined);
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("checkConfig: skills", () => {
	it("passes a valid skill", async () => {
		const path = skill(join(agentDir, "skills"), "good-skill");
		const result = await checkConfig(options());
		expect(result.findings).toEqual([]);
		expect(result.checked).toContainEqual({ kind: "skill", path });
		expect(result.errorCount).toBe(0);
	});

	it("reports a YAML `: ` in the description as an error on the file line", async () => {
		const path = write(join(agentDir, "skills", "inline-display", "SKILL.md"), YAML_BUG_SKILL);
		const result = await checkConfig(options());
		expect(errors(result)).toEqual([
			{
				severity: "error",
				kind: "skill",
				path,
				message: "Nested mappings are not allowed in compact mappings at line 2, column 14",
				line: 3,
				column: 14,
			},
		]);
	});

	it("reports a description over 1024 characters as an error", async () => {
		const path = write(join(agentDir, "skills", "too-long", "SKILL.md"), LONG_DESCRIPTION_SKILL);
		const result = await checkConfig(options());
		expect(errors(result)).toEqual([
			{
				severity: "error",
				kind: "skill",
				path,
				message: "description exceeds 1024 characters (1036)",
				line: 3,
				column: 14,
			},
		]);
	});

	it("reports a name collision between two valid skills as a warning", async () => {
		skill(join(agentDir, "skills"), "dup");
		const loser = write(
			join(agentDir, "skills", "other", "SKILL.md"),
			"---\nname: dup\ndescription: Same name, other dir.\n---\n",
		);
		const result = await checkConfig(options());
		expect(errors(result)).toEqual([]);
		expect(warnings(result)).toHaveLength(1);
		expect(warnings(result)[0]).toMatchObject({ kind: "skill", path: loser });
		expect(warnings(result)[0].message).toMatch(/^name "dup" collision/);
	});

	it("checks project skills even though the project is untrusted", async () => {
		const path = write(join(cwd, ".pi", "skills", "inline-display", "SKILL.md"), YAML_BUG_SKILL);
		expect(errors(await checkConfig(options()))).toMatchObject([{ path, line: 3 }]);
		expect(errors(await checkConfig({ ...options(), includeProject: false }))).toEqual([]);
	});

	it("finds a broken skill in a hub bundle linked through settings packages", async () => {
		const bundle = join(agentDir, "hub", "bundles", "acme", "tools", "v1");
		const path = write(join(bundle, "skills", "inline-display", "SKILL.md"), YAML_BUG_SKILL);
		write(join(agentDir, "settings.json"), JSON.stringify({ packages: [bundle] }, null, 2));
		write(
			join(agentDir, "hub", "state.json"),
			JSON.stringify({
				bundles: { "acme/tools": { version: 1, enabled: true, path: bundle, kinds: ["skills"], track: "latest" } },
			}),
		);
		const result = await checkConfig(options());
		expect(errors(result)).toMatchObject([{ kind: "skill", path, line: 3, column: 14 }]);
		expect(result.checked).toContainEqual({ kind: "hub", path: bundle });
	});

	it("reports a missing local package as an error", async () => {
		const missing = join(agentDir, "hub", "bundles", "acme", "gone", "v2");
		write(join(agentDir, "settings.json"), JSON.stringify({ packages: [missing] }));
		const result = await checkConfig(options());
		expect(errors(result)).toMatchObject([{ kind: "bundle", path: missing }]);
	});
});

describe("checkConfig: prompts and themes", () => {
	it("reports invalid prompt frontmatter as an error", async () => {
		const path = write(
			join(agentDir, "prompts", "review.md"),
			"---\ndescription: Review: the diff: now\n---\nReview $1\n",
		);
		const result = await checkConfig(options());
		expect(errors(result)).toMatchObject([{ kind: "prompt", path, line: 2 }]);
		expect(errors(result)[0].message).toMatch(/at line 1, column \d+$/);
	});

	it("reports a prompt name collision as a warning", async () => {
		write(join(agentDir, "prompts", "review.md"), "Review the diff\n");
		const loser = write(join(cwd, ".pi", "prompts", "review.md"), "Review the project diff\n");
		const result = await checkConfig(options());
		expect(errors(result)).toEqual([]);
		// Project prompts win, like at startup: the user prompt is the one skipped.
		expect(warnings(result)).toHaveLength(1);
		expect(warnings(result)[0].message).toMatch(/^name "\/review" collision/);
		expect([loser, join(agentDir, "prompts", "review.md")]).toContain(warnings(result)[0].path);
	});

	it("reports invalid theme JSON as an error", async () => {
		const path = write(join(agentDir, "themes", "broken.json"), '{\n  "name": "broken"\n  "colors": {}\n}\n');
		const result = await checkConfig(options());
		expect(errors(result)).toMatchObject([{ kind: "theme", path, line: 3 }]);
		expect(errors(result)[0].message).toMatch(/^Failed to parse theme/);
	});

	it("reports a theme missing required colors as an error", async () => {
		const path = write(join(agentDir, "themes", "partial.json"), JSON.stringify({ name: "partial", colors: {} }));
		const result = await checkConfig(options());
		expect(errors(result)).toMatchObject([{ kind: "theme", path }]);
		expect(errors(result)[0].message).toMatch(/^Invalid theme/);
		expect(errors(result)[0].message).toContain("Missing required color tokens");
	});
});

describe("checkConfig: settings, models, keybindings, mcp, hub", () => {
	it("reports a settings.json syntax error as an error", async () => {
		const path = write(join(agentDir, "settings.json"), '{\n  "theme": "dark"\n  "quietStartup": true\n}\n');
		const result = await checkConfig(options());
		expect(errors(result)).toMatchObject([{ kind: "settings", path, line: 3, column: 3 }]);
	});

	it("reports a settings type mismatch as a warning", async () => {
		const path = write(
			join(agentDir, "settings.json"),
			JSON.stringify({ theme: "dark", defaultThinkingLevel: "loud", quietStartup: 3 }, null, 2),
		);
		const result = await checkConfig(options());
		expect(errors(result)).toEqual([]);
		expect(warnings(result)).toEqual([
			{
				severity: "warning",
				kind: "settings",
				path,
				message: "defaultThinkingLevel: must be equal to one of the allowed values",
				line: 3,
				column: 3,
			},
			{
				severity: "warning",
				kind: "settings",
				path,
				message: 'quietStartup: must be boolean or "header"',
				line: 4,
				column: 3,
			},
		]);
	});

	it("reports a models.json schema error as an error", async () => {
		const path = write(
			join(agentDir, "models.json"),
			JSON.stringify({ providers: { acme: { models: [{ name: "No id" }] } } }, null, 2),
		);
		const result = await checkConfig(options());
		expect(errors(result)).toMatchObject([{ kind: "models", path }]);
		expect(errors(result)[0].message).toMatch(/^Invalid models.json schema:\n {2}- providers\.acme\.models\.0\.id/);
		expect(errors(result)[0].message).not.toContain("File:");
	});

	it("checks enabled hub model bundles beneath models.json", async () => {
		const bundle = join(agentDir, "hub", "bundles", "acme", "models", "v1");
		const path = write(join(bundle, "models", "models.json"), "{ not json");
		write(
			join(agentDir, "hub", "state.json"),
			JSON.stringify({
				bundles: { "acme/models": { version: 1, enabled: true, path: bundle, kinds: ["models"], track: "latest" } },
			}),
		);
		const result = await checkConfig(options());
		expect(errors(result)).toMatchObject([{ kind: "models", path }]);
		expect(errors(result)[0].message).toMatch(/^Failed to parse models.json/);
	});

	it("reports keybindings.json problems", async () => {
		const path = write(
			join(agentDir, "keybindings.json"),
			JSON.stringify({ "app.model.select": "ctrl+l", "app.clear": "ctrl+nope" }, null, 2),
		);
		const result = await checkConfig(options());
		expect(warnings(result)).toMatchObject([{ kind: "keybindings", path, line: 3 }]);
		write(path, "{ broken");
		expect(errors(await checkConfig(options()))).toMatchObject([{ kind: "keybindings", path }]);
	});

	it("reports an mcp.json that is not an object as an error", async () => {
		const path = write(join(agentDir, "mcp.json"), "[]", 0o600);
		const result = await checkConfig(options());
		expect(errors(result)).toEqual([
			{
				severity: "error",
				kind: "mcp",
				path,
				message: `${path} is not a JSON object. Expected {"mcpServers": { ... }}.`,
			},
		]);
	});

	it("reports mcp.json warnings, such as chmod advice, as warnings", async () => {
		const path = write(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: {} }), 0o644);
		const result = await checkConfig(options());
		expect(errors(result)).toEqual([]);
		expect(warnings(result)).toMatchObject([{ kind: "mcp", path }]);
		expect(warnings(result)[0].message).toContain(`chmod 600 ${path}`);
	});

	it("reports a hub state row whose path is missing as an error", async () => {
		const missing = join(agentDir, "hub", "bundles", "acme", "gone", "v3");
		write(
			join(agentDir, "hub", "state.json"),
			JSON.stringify({
				bundles: { "acme/gone": { version: 3, enabled: false, path: missing, kinds: ["skills"], track: "latest" } },
			}),
		);
		const result = await checkConfig(options());
		expect(errors(result)).toEqual([
			{
				severity: "error",
				kind: "hub",
				path: missing,
				message: 'path does not exist (hub/state.json row "acme/gone" v3)',
			},
		]);
	});
});

describe("classifyConfigPath", () => {
	it.each([
		["~agent/settings.json", "settings"],
		["~agent/models.json", "models"],
		["~agent/keybindings.json", "keybindings"],
		["~agent/mcp.json", "mcp"],
		["~agent/skills", "skill"],
		["~agent/skills/foo/SKILL.md", "skill"],
		["~agent/skills/foo/scripts/run.sh", "skill"],
		["~agent/prompts/review.md", "prompt"],
		["~agent/prompts/notes.txt", undefined],
		["~agent/themes/night.json", "theme"],
		["~agent/themes/readme.md", undefined],
		["~agent/extensions/thing/index.ts", "extension"],
		["~agent/hub/state.json", "hub"],
		["~agent/hub/bundles/acme/tools/v1", "bundle"],
		["~agent/hub/bundles/acme/tools/v1/README.md", "bundle"],
		["~agent/hub/bundles/acme/tools/v1/skills/x/scripts/a.sh", "skill"],
		["~agent/hub/bundles/acme/tools/v1/prompts/p.md", "prompt"],
		["~agent/hub/bundles/acme/tools/v1/themes/t.json", "theme"],
		["~agent/hub/bundles/acme/tools/v1/models/models.json", "models"],
		["~agent/hub/bundles/acme/tools/v1/settings/settings.json", "settings"],
		["~agent/hub/bundles/acme/tools/v1/extensions/e/index.ts", "extension"],
		["~agent/sessions/abc.jsonl", undefined],
		["~agent/auth.json", undefined],
		["~project/.pi/settings.json", "settings"],
		["~project/.pi/mcp.json", "mcp"],
		["~project/.pi/skills/x/SKILL.md", "skill"],
		["~project/.pi/prompts/p.md", "prompt"],
		["~project/src/index.ts", undefined],
		["~project/settings.json", undefined],
		["/somewhere/else/repo/skills/thing/SKILL.md", "skill"],
		["/somewhere/else/repo/README.md", undefined],
	])("%s → %s", (input, expected) => {
		const path = input.replace("~agent", agentDir).replace("~project", cwd);
		expect(classifyConfigPath(path, options())).toBe(expected);
	});

	it("resolves a relative path against cwd and is fast", () => {
		expect(classifyConfigPath(".pi/settings.json", options())).toBe("settings");
		const started = performance.now();
		for (let index = 0; index < 10_000; index++)
			classifyConfigPath(join(agentDir, "skills", "x", "SKILL.md"), options());
		expect((performance.now() - started) / 10_000).toBeLessThan(0.05);
	});
});

describe("checkConfigPaths", () => {
	it("checks a SKILL.md outside any skills dir as a skill", async () => {
		const path = write(join(root, "repo", "SKILL.md"), LONG_DESCRIPTION_SKILL);
		const result = await checkConfigPaths([path], options());
		expect(errors(result)).toMatchObject([{ path, message: "description exceeds 1024 characters (1036)" }]);
	});

	it("checks the skill's SKILL.md for a file inside a skill dir", async () => {
		const path = write(join(agentDir, "skills", "inline-display", "SKILL.md"), YAML_BUG_SKILL);
		const script = write(join(agentDir, "skills", "inline-display", "scripts", "build.sh"), "echo hi\n");
		const result = await checkConfigPaths([script], options());
		expect(result.checked).toEqual([{ kind: "skill", path }]);
		expect(errors(result)).toMatchObject([{ path, line: 3 }]);
	});

	it("does not report collisions with the rest of the config for one resource", async () => {
		skill(join(agentDir, "skills"), "dup");
		const path = write(
			join(cwd, ".pi", "skills", "dup", "SKILL.md"),
			"---\nname: dup\ndescription: Project copy.\n---\n",
		);
		expect((await checkConfig(options())).warningCount).toBe(1);
		const result = await checkConfigPaths([path], options());
		expect(result.findings).toEqual([]);
		expect(result.checked).toEqual([{ kind: "skill", path }]);
	});

	it("checks every resource in a hub bundle dir", async () => {
		const bundle = join(agentDir, "hub", "bundles", "acme", "tools", "v1");
		const broken = write(join(bundle, "skills", "inline-display", "SKILL.md"), YAML_BUG_SKILL);
		const good = skill(join(bundle, "skills"), "fine");
		const models = write(
			join(bundle, "models", "models.json"),
			JSON.stringify({ providers: { x: { models: [{}] } } }),
		);
		const result = await checkConfigPaths([bundle], { ...options(), kindHint: "bundle" });
		expect(result.checked).toEqual(
			expect.arrayContaining([
				{ kind: "bundle", path: bundle },
				{ kind: "skill", path: good },
				{ kind: "skill", path: broken },
				{ kind: "models", path: models },
			]),
		);
		expect(errors(result).map((finding) => finding.path)).toEqual([models, broken].sort());
		// The same dir is recognized without a hint.
		expect((await checkConfigPaths([bundle], options())).errorCount).toBe(2);
	});

	it("checks a package root outside the hub", async () => {
		const pkg = join(root, "my-package");
		const path = write(join(pkg, "prompts", "bad.md"), "---\nx: [\n---\nbody\n");
		const result = await checkConfigPaths([pkg], options());
		expect(errors(result)).toMatchObject([{ kind: "prompt", path }]);
	});

	it("ignores a path that is not phi config", async () => {
		const path = write(join(root, "notes", "todo.txt"), "nothing\n");
		const result = await checkConfigPaths([path], options());
		expect(result).toEqual({ findings: [], checked: [], errorCount: 0, warningCount: 0 });
	});

	it("reports a missing path as an error", async () => {
		const path = join(agentDir, "skills", "nope", "SKILL.md");
		const result = await checkConfigPaths([path], options());
		expect(result.findings).toEqual([{ severity: "error", kind: "skill", path, message: "path does not exist" }]);
	});

	it("checks the agent dir itself", async () => {
		write(join(agentDir, "settings.json"), "{ nope");
		const path = write(join(agentDir, "skills", "too-long", "SKILL.md"), LONG_DESCRIPTION_SKILL);
		const result = await checkConfigPaths([agentDir], options());
		expect(errors(result).map((finding) => finding.kind)).toEqual(["settings", "skill"]);
		expect(result.checked).toContainEqual({ kind: "skill", path });
	});
});

describe("formatConfigCheck", () => {
	it("prints findings, the summary and an nginx-style verdict", async () => {
		const path = write(join(agentDir, "skills", "too-long", "SKILL.md"), LONG_DESCRIPTION_SKILL);
		skill(join(agentDir, "skills"), "fine");
		const result = await checkConfig(options());
		expect(formatConfigCheck(result, { tildify: false }).split("\n")).toEqual([
			`  ✗ ${path}:3:14  description exceeds 1024 characters (1036)`,
			"checked 2 skills",
			"phi config: test failed (1 error)",
		]);
	});

	it("passes with warnings unless strict", () => {
		const result: ConfigCheckResult = {
			findings: [{ severity: "warning", kind: "mcp", path: "/x/mcp.json", message: "readable by others" }],
			checked: [
				{ kind: "mcp", path: "/x/mcp.json" },
				{ kind: "settings", path: "/x/settings.json" },
				{ kind: "settings", path: "/y/settings.json" },
				{ kind: "hub", path: "/x/hub/bundles/a/b/v1" },
			],
			errorCount: 0,
			warningCount: 1,
		};
		expect(formatConfigCheck(result).split("\n")).toEqual([
			"  ! /x/mcp.json  readable by others",
			"checked 2 settings files, mcp.json, 1 hub bundle",
			"phi config: test is successful with 1 warning",
		]);
		expect(formatConfigCheck(result, { strict: true, summary: false }).split("\n")).toEqual([
			"  ! /x/mcp.json  readable by others",
			"phi config: test failed (1 warning, --strict)",
		]);
		expect(formatConfigCheck({ findings: [], checked: [], errorCount: 0, warningCount: 0 })).toBe(
			"checked nothing: no phi config found\nphi config: test is successful",
		);
	});

	it("colors only when asked", () => {
		const result: ConfigCheckResult = { findings: [], checked: [], errorCount: 0, warningCount: 0 };
		expect(formatConfigCheck(result)).not.toContain("\x1b[");
		expect(formatConfigCheck(result, { color: true })).toContain("\x1b[32m");
	});
});

describe("phi config check CLI", () => {
	function run(args: string[]) {
		const out: string[] = [];
		const err: string[] = [];
		return runConfigCheckCommand(args, {
			cwd,
			agentDir,
			color: false,
			stdout: (text) => out.push(text),
			stderr: (text) => err.push(text),
		}).then((code) => ({ code, out: out.join("\n"), err: err.join("\n") }));
	}

	it("exits 0 when the test is successful", async () => {
		skill(join(agentDir, "skills"), "fine");
		const { code, out } = await run([]);
		expect(code).toBe(CONFIG_CHECK_EXIT.ok);
		expect(out).toBe("checked 1 skill\nphi config: test is successful");
	});

	it("exits 1 when the test fails, and checks relative paths against cwd", async () => {
		write(join(cwd, ".pi", "skills", "too-long", "SKILL.md"), LONG_DESCRIPTION_SKILL);
		const { code, out } = await run([".pi/skills/too-long"]);
		expect(code).toBe(CONFIG_CHECK_EXIT.failed);
		expect(out).toContain("description exceeds 1024 characters (1036)");
		expect(out.endsWith("phi config: test failed (1 error)")).toBe(true);
	});

	it("exits 2 on a usage error", async () => {
		const { code, err } = await run(["--bogus"]);
		expect(code).toBe(CONFIG_CHECK_EXIT.usage);
		expect(err).toContain('Unknown option --bogus for "config check"');
	});

	it("prints the result as JSON with --json", async () => {
		const path = write(join(agentDir, "skills", "inline-display", "SKILL.md"), YAML_BUG_SKILL);
		const { code, out } = await run(["--json"]);
		expect(code).toBe(CONFIG_CHECK_EXIT.failed);
		const parsed = JSON.parse(out) as ConfigCheckResult;
		expect(parsed.errorCount).toBe(1);
		expect(parsed.findings[0]).toMatchObject({ path, line: 3, column: 14 });
	});

	it("fails on warnings with --strict and prints only findings with -q", async () => {
		write(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: {} }), 0o644);
		expect((await run([])).code).toBe(CONFIG_CHECK_EXIT.ok);
		const strict = await run(["--strict", "-q"]);
		expect(strict.code).toBe(CONFIG_CHECK_EXIT.failed);
		expect(strict.out).not.toContain("checked");
		expect(strict.out.split("\n")).toHaveLength(2);
	});

	it("skips project config with --no-project", async () => {
		write(join(cwd, ".pi", "skills", "too-long", "SKILL.md"), LONG_DESCRIPTION_SKILL);
		expect((await run([])).code).toBe(CONFIG_CHECK_EXIT.failed);
		expect((await run(["--no-project"])).code).toBe(CONFIG_CHECK_EXIT.ok);
	});
});
