// Exowatt fork test: the built-in `hub` extension is the client side of the
// phi hub contract (Exowatt-Labs/phi-hub, docs/contract.md). These cover the
// pure logic the no-muddling invariant rests on — path safety, single-entry
// settings linking, state transitions, never-auto-applied settings fragments,
// the secret guard, and residue-free instruction injection.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import { FileSettingsStorage } from "../src/core/settings-manager.ts";
import { HubClient } from "../src/extensions/hub/client.ts";
import { DEFAULT_HUB_URL, isHubToken, normalizeHubUrl, resolveHubUrl } from "../src/extensions/hub/hub-config.ts";
import hubExtension from "../src/extensions/hub/index.ts";
import { InstructionsProvider, renderInstructionsBlock } from "../src/extensions/hub/instructions.ts";
import { bundleVersionDir, createHubPaths } from "../src/extensions/hub/paths.ts";
import { bundleKey, formatBundleRef, isSafeRefSegment, parseBundleRef } from "../src/extensions/hub/refs.ts";
import { findSecretViolation, isForbiddenBundleFileName } from "../src/extensions/hub/secrets.ts";
import {
	deepMergeJson,
	linkPackage,
	readLinkedPackagePaths,
	relinkPackage,
	unlinkPackage,
} from "../src/extensions/hub/settings-file.ts";
import {
	applyFragment,
	diffFragment,
	findLatestBackup,
	readBundleFragment,
	revertLatestBackup,
} from "../src/extensions/hub/settings-fragment.ts";
import { withEnabled, withImported, withRemoved, writeHubState } from "../src/extensions/hub/state.ts";
import { detectBundleKinds, validateBundleFilePath } from "../src/extensions/hub/store.ts";

let root: string;
let agentDir: string;
let projectDir: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "phi-hub-test-"));
	agentDir = join(root, "agent");
	projectDir = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(projectDir, { recursive: true });
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function storage(): FileSettingsStorage {
	return new FileSettingsStorage(projectDir, agentDir);
}

function readSettings(): Record<string, unknown> {
	return JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
}

describe("hub extension registration", () => {
	it("registers the /hub command, the agent tools, and the instruction hook", async () => {
		const extension = await loadExtensionFromFactory(
			hubExtension,
			process.cwd(),
			createEventBus(),
			createExtensionRuntime(),
			"<inline:hub>",
		);

		expect(extension.commands.get("hub")?.description).toBe(
			"Share and install phi configuration through the phi hub",
		);
		expect([...extension.tools.keys()].sort()).toEqual([
			"hub_import",
			"hub_publish",
			"hub_search",
			"hub_status",
			"hub_toggle",
		]);
		expect(extension.handlers.has("before_agent_start")).toBe(true);
		expect(extension.handlers.has("session_start")).toBe(true);
	});
});

describe("bundle refs", () => {
	it("parses plain, pinned, and latest references", () => {
		expect(parseBundleRef("felipe/routing")).toEqual({ owner: "felipe", slug: "routing" });
		expect(parseBundleRef(" felipe/routing@3 ")).toEqual({ owner: "felipe", slug: "routing", version: 3 });
		expect(parseBundleRef("felipe/routing@v12")).toEqual({ owner: "felipe", slug: "routing", version: 12 });
		expect(parseBundleRef("felipe/routing@latest")).toEqual({ owner: "felipe", slug: "routing" });
	});

	it("rejects references that could escape the store", () => {
		expect(() => parseBundleRef("../../etc/passwd")).toThrow(/Invalid bundle/);
		expect(() => parseBundleRef("felipe/..")).toThrow(/Invalid bundle slug/);
		expect(() => parseBundleRef("felipe")).toThrow(/Use owner\/slug/);
		expect(() => parseBundleRef("a/b/c")).toThrow(/Use owner\/slug/);
		expect(() => parseBundleRef("felipe/routing@0")).toThrow(/Versions start at 1/);
		expect(() => parseBundleRef("felipe/routing@next")).toThrow(/Invalid bundle version/);
		expect(isSafeRefSegment("..")).toBe(false);
		expect(isSafeRefSegment("with/slash")).toBe(false);
		expect(isSafeRefSegment("ok-name_1.2")).toBe(true);
	});

	it("formats refs back", () => {
		expect(bundleKey({ owner: "felipe", slug: "routing" })).toBe("felipe/routing");
		expect(formatBundleRef({ owner: "felipe", slug: "routing", version: 4 })).toBe("felipe/routing@v4");
		expect(formatBundleRef({ owner: "felipe", slug: "routing" })).toBe("felipe/routing");
	});
});

describe("bundle path safety", () => {
	it("accepts ordinary relative bundle paths", () => {
		expect(validateBundleFilePath("skills/review/SKILL.md")).toBe("skills/review/SKILL.md");
		expect(validateBundleFilePath("themes/exowatt.json")).toBe("themes/exowatt.json");
	});

	it("rejects traversal, absolute, git, and control-character paths", () => {
		for (const bad of [
			"../escape.md",
			"skills/../../escape.md",
			"/etc/passwd",
			"C:/Windows/system32",
			"skills\\review\\SKILL.md",
			".git/config",
			"skills/.git/config",
			"skills//double.md",
			"./relative.md",
			" leading-space.md",
		]) {
			expect(() => validateBundleFilePath(bad), bad).toThrow(/Invalid bundle path/);
		}
		expect(() => validateBundleFilePath("skills/null\u0000.md")).toThrow(/control characters/);
	});

	it("detects the bundle kinds present in a file list", () => {
		expect(detectBundleKinds(["skills/a/SKILL.md", "instructions/AGENTS.md", "README.md"])).toEqual([
			"instructions",
			"skills",
		]);
		expect(detectBundleKinds(["README.md"])).toEqual([]);
	});
});

describe("secret guard", () => {
	it("refuses credential-shaped filenames", () => {
		expect(isForbiddenBundleFileName("extensions/models.json")).toBe(true);
		expect(isForbiddenBundleFileName("auth.json")).toBe(true);
		expect(isForbiddenBundleFileName("hub.json")).toBe(true);
		expect(isForbiddenBundleFileName("credentials.yaml")).toBe(true);
		expect(isForbiddenBundleFileName(".env.local")).toBe(true);
		expect(isForbiddenBundleFileName("skills/review/SKILL.md")).toBe(false);
	});

	it("refuses credential-shaped content", () => {
		const cases: Array<[string, string]> = [
			["a.md", "key = sk-ant-api03-abc"],
			["b.md", "OPENAI=sk-proj-abcdef"],
			["c.md", "AKIAIOSFODNN7EXAMPLE"],
			["d.md", "-----BEGIN OPENSSH PRIVATE KEY-----"],
			["e.md", "xoxb-1234-5678"],
			["f.md", "ghp_0123456789"],
			["g.md", "phk_deadbeef"],
		];
		for (const [path, content] of cases) {
			expect(findSecretViolation(path, content), content).toBeDefined();
		}
		expect(findSecretViolation("skills/review/SKILL.md", "Review carefully.")).toBeUndefined();
	});
});

describe("settings linking", () => {
	it("adds exactly one entry and is idempotent", () => {
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "dark", packages: ["npm:pi-skills"] }));
		const store = storage();
		const bundlePath = join(agentDir, "hub", "bundles", "felipe", "routing", "v1");

		expect(linkPackage(store, bundlePath)).toBe(true);
		expect(linkPackage(store, bundlePath)).toBe(false);
		expect(readLinkedPackagePaths(store)).toEqual(["npm:pi-skills", bundlePath]);
		expect(readSettings().theme).toBe("dark");
	});

	it("removes only its own entry and is idempotent", () => {
		const store = storage();
		const bundlePath = join(agentDir, "hub", "bundles", "felipe", "routing", "v1");
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				theme: "dark",
				enabledModels: ["claude-*"],
				packages: ["npm:pi-skills", bundlePath, { source: "git:github.com/user/repo", skills: [] }],
			}),
		);

		expect(unlinkPackage(store, bundlePath)).toBe(true);
		expect(unlinkPackage(store, bundlePath)).toBe(false);

		const settings = readSettings();
		expect(settings.packages).toEqual(["npm:pi-skills", { source: "git:github.com/user/repo", skills: [] }]);
		expect(settings.theme).toBe("dark");
		expect(settings.enabledModels).toEqual(["claude-*"]);
	});

	it("creates the packages array when settings.json has none", () => {
		const store = storage();
		const bundlePath = join(agentDir, "hub", "bundles", "felipe", "routing", "v1");
		expect(linkPackage(store, bundlePath)).toBe(true);
		expect(readSettings()).toEqual({ packages: [bundlePath] });
	});

	it("repoints an upgraded bundle without leaving both versions linked", () => {
		const store = storage();
		const v1 = join(agentDir, "hub", "bundles", "felipe", "routing", "v1");
		const v2 = join(agentDir, "hub", "bundles", "felipe", "routing", "v2");
		linkPackage(store, v1);
		relinkPackage(store, v1, v2);
		expect(readLinkedPackagePaths(store)).toEqual([v2]);
	});

	it("refuses to touch a settings file that is not valid JSON", () => {
		writeFileSync(join(agentDir, "settings.json"), "{ not json");
		expect(() => linkPackage(storage(), "/tmp/whatever")).toThrow(/not valid JSON/);
	});
});

describe("state transitions", () => {
	const row = {
		version: 2,
		enabled: true,
		path: "/store/felipe/routing/v2",
		kinds: ["skills"],
	};

	it("imports, toggles, and removes", () => {
		const imported = withImported({}, "felipe/routing", row);
		expect(imported["felipe/routing"].enabled).toBe(true);

		const disabled = withEnabled(imported, "felipe/routing", false);
		expect(disabled["felipe/routing"].enabled).toBe(false);
		// Disable keeps files and state; only the link goes away.
		expect(disabled["felipe/routing"].path).toBe(row.path);
		expect(imported["felipe/routing"].enabled).toBe(true);

		expect(withRemoved(disabled, "felipe/routing")).toEqual({});
		expect(withRemoved({}, "missing")).toEqual({});
	});

	it("refuses to toggle a bundle that was never imported", () => {
		expect(() => withEnabled({}, "felipe/routing", true)).toThrow(/is not imported/);
	});
});

describe("hub config", () => {
	it("resolves the url from the environment, then storage, then the default", () => {
		vi.stubEnv("PHI_HUB_URL", "");
		expect(resolveHubUrl()).toBe(DEFAULT_HUB_URL);
		expect(resolveHubUrl("https://hub.example.com/")).toBe("https://hub.example.com");
		vi.stubEnv("PHI_HUB_URL", "https://override.example.com/");
		expect(resolveHubUrl("https://hub.example.com")).toBe("https://override.example.com");
		vi.unstubAllEnvs();
	});

	it("recognizes hub tokens", () => {
		expect(isHubToken(`phk_${"a".repeat(40)}`)).toBe(true);
		expect(isHubToken("phk_short")).toBe(false);
		expect(isHubToken("sk-ant-whatever")).toBe(false);
		expect(normalizeHubUrl("https://x.test///")).toBe("https://x.test");
	});
});

describe("settings fragments", () => {
	it("deep merges without dropping sibling keys", () => {
		expect(
			deepMergeJson(
				{ compaction: { enabled: true, reserveTokens: 16384 }, theme: "dark" },
				{
					compaction: { reserveTokens: 8192 },
				},
			),
		).toEqual({ compaction: { enabled: true, reserveTokens: 8192 }, theme: "dark" });
	});

	it("diffs key by key, backs up, applies, and reverts", async () => {
		const paths = createHubPaths(agentDir);
		const store = storage();
		writeFileSync(
			paths.settingsPath,
			JSON.stringify({ theme: "dark", compaction: { enabled: true, reserveTokens: 16384 } }, null, 2),
		);
		writeFileSync(paths.keybindingsPath, JSON.stringify({ "app.tools.expand": "ctrl+t" }, null, 2));

		const versionDir = bundleVersionDir(paths, "felipe", "routing", 1);
		mkdirSync(join(versionDir, "settings"), { recursive: true });
		writeFileSync(
			join(versionDir, "settings", "settings.json"),
			JSON.stringify({ theme: "exowatt", compaction: { reserveTokens: 8192 } }),
		);
		writeFileSync(
			join(versionDir, "settings", "keybindings.json"),
			JSON.stringify({ "app.session.rename": "ctrl+r" }),
		);

		const fragment = await readBundleFragment(versionDir);
		const diff = await diffFragment(store, paths.keybindingsPath, fragment);
		expect(diff).toEqual([
			{ target: "settings.json", key: "theme", before: "dark", after: "exowatt" },
			{ target: "settings.json", key: "compaction.reserveTokens", before: 16384, after: 8192 },
			{ target: "keybindings.json", key: "app.session.rename", before: undefined, after: "ctrl+r" },
		]);

		// Nothing is applied until the caller commits.
		expect(readSettings().theme).toBe("dark");

		const applied = await applyFragment(store, paths, fragment, diff);
		expect(applied.backups).toHaveLength(2);
		expect(readSettings()).toEqual({ theme: "exowatt", compaction: { enabled: true, reserveTokens: 8192 } });
		expect(JSON.parse(readFileSync(paths.keybindingsPath, "utf-8"))).toEqual({
			"app.tools.expand": "ctrl+t",
			"app.session.rename": "ctrl+r",
		});

		expect((await findLatestBackup(paths.backupsDir))?.timestamp).toBe(applied.timestamp);

		const reverted = await revertLatestBackup(store, paths);
		expect(reverted?.restored).toEqual(["settings.json", "keybindings.json"]);
		expect(readSettings()).toEqual({ theme: "dark", compaction: { enabled: true, reserveTokens: 16384 } });
		expect(JSON.parse(readFileSync(paths.keybindingsPath, "utf-8"))).toEqual({ "app.tools.expand": "ctrl+t" });
	});

	it("reports no backup to revert before anything is applied", async () => {
		const paths = createHubPaths(agentDir);
		expect(await revertLatestBackup(storage(), paths)).toBeUndefined();
	});
});

describe("instruction injection", () => {
	function writeInstructions(version: number, text: string): string {
		const paths = createHubPaths(agentDir);
		const versionDir = bundleVersionDir(paths, "felipe", "rules", version);
		mkdirSync(join(versionDir, "instructions"), { recursive: true });
		writeFileSync(join(versionDir, "instructions", "AGENTS.md"), text);
		return versionDir;
	}

	it("renders only enabled bundles", async () => {
		const versionDir = writeInstructions(1, "Always cite the runbook.");
		const enabled = {
			"felipe/rules": { version: 1, enabled: true, path: versionDir, kinds: ["instructions"] },
		};

		const block = await renderInstructionsBlock(enabled);
		expect(block).toContain("Always cite the runbook.");
		expect(block).toContain("felipe/rules — instructions/AGENTS.md");

		const disabled = { "felipe/rules": { ...enabled["felipe/rules"], enabled: false } };
		expect(await renderInstructionsBlock(disabled)).toBe("");
	});

	it("re-reads when hub state changes", async () => {
		const paths = createHubPaths(agentDir);
		const versionDir = writeInstructions(1, "Prefer small diffs.");
		const provider = new InstructionsProvider(paths);
		expect(await provider.getBlock()).toBe("");

		await writeHubState(paths.statePath, {
			"felipe/rules": { version: 1, enabled: true, path: versionDir, kinds: ["instructions"] },
		});
		expect(await provider.getBlock()).toContain("Prefer small diffs.");

		await writeHubState(paths.statePath, {
			"felipe/rules": { version: 1, enabled: false, path: versionDir, kinds: ["instructions"] },
		});
		expect(await provider.getBlock()).toBe("");
	});

	it("appends to the turn's system prompt and leaves nothing behind once disabled", async () => {
		vi.stubEnv("PHI_CODING_AGENT_DIR", agentDir);
		const paths = createHubPaths(agentDir);
		const versionDir = writeInstructions(1, "Never deploy on Friday.");
		await writeHubState(paths.statePath, {
			"felipe/rules": { version: 1, enabled: true, path: versionDir, kinds: ["instructions"] },
		});

		const extension = await loadExtensionFromFactory(
			hubExtension,
			projectDir,
			createEventBus(),
			createExtensionRuntime(),
			"<inline:hub>",
		);
		const handler = extension.handlers.get("before_agent_start")?.[0];
		expect(handler).toBeDefined();

		const enabledResult = (await handler?.({ systemPrompt: "BASE PROMPT" }, { cwd: projectDir })) as
			| { systemPrompt?: string }
			| undefined;
		expect(enabledResult?.systemPrompt).toContain("BASE PROMPT");
		expect(enabledResult?.systemPrompt).toContain("Never deploy on Friday.");

		await writeHubState(paths.statePath, {
			"felipe/rules": { version: 1, enabled: false, path: versionDir, kinds: ["instructions"] },
		});
		expect(await handler?.({ systemPrompt: "BASE PROMPT" }, { cwd: projectDir })).toBeUndefined();
		vi.unstubAllEnvs();
	});
});

describe("HubClient.publishVersion response parsing", () => {
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	async function publishAgainst(payload: unknown): Promise<number> {
		globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(payload), { status: 200 })) as typeof fetch;
		const client = new HubClient("https://hub.example", "phk_0123456789abcdef0123456789abcdef01234567");
		return client.publishVersion(
			{ owner: "farce", slug: "demo" },
			{ files: [{ path: "skills/demo.md", content: "hi" }] },
		);
	}

	it("reads the nested version object the hub returns", async () => {
		await expect(
			publishAgainst({ ref: "farce/demo", version: { version: 3, changelog: "x" }, files: [] }),
		).resolves.toBe(3);
	});

	it("falls back to a flat version number", async () => {
		await expect(publishAgainst({ ref: "farce/demo", version: 2 })).resolves.toBe(2);
	});
});
