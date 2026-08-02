// Exowatt fork test: the hub client's import lifecycle against a stub hub.
// The invariant under test is "no muddling": an imported bundle lives in its own
// store and is linked by exactly one absolute-path entry in global settings, so
// disable/enable/remove are single reversible operations with zero residue.
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeHubConfig } from "../src/extensions/hub/hub-config.ts";
import {
	createHubEnvironment,
	type HubEnvironment,
	importBundle,
	publishBundle,
	removeBundle,
	setBundleEnabled,
	syncBundles,
} from "../src/extensions/hub/operations.ts";
import { readLinkedPackagePaths } from "../src/extensions/hub/settings-file.ts";
import { readHubState } from "../src/extensions/hub/state.ts";
import { readProvenance } from "../src/extensions/hub/store.ts";

const TOKEN = `phk_${"a".repeat(40)}`;

interface StubHub {
	url: string;
	latestVersion: number;
	filesByVersion: Map<number, Array<{ path: string; content: string }>>;
	events: Array<{ path: string; action: string; version?: number }>;
	published: Array<{ path: string; body: Record<string, unknown> }>;
}

const servers: Server[] = [];
let root: string;
let agentDir: string;
let projectDir: string;
let hub: StubHub;
let env: HubEnvironment;

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(chunk as Buffer);
	const text = Buffer.concat(chunks).toString("utf-8");
	return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

function sendJson(response: ServerResponse, value: unknown, status = 200): void {
	response.writeHead(status, { "Content-Type": "application/json" });
	response.end(JSON.stringify(value));
}

async function startStubHub(): Promise<StubHub> {
	const state: StubHub = {
		url: "",
		latestVersion: 1,
		filesByVersion: new Map([[1, [{ path: "skills/routing/SKILL.md", content: "# Routing\nv1 skill\n" }]]]),
		events: [],
		published: [],
	};

	const server = createServer((request, response) => {
		void (async () => {
			const url = new URL(request.url ?? "/", "http://localhost");
			const path = url.pathname;

			if (path === "/api/me") return sendJson(response, { handle: "felipe", email: "felipe@exowatt.com" });
			if (path === "/api/bundles" && request.method === "POST") {
				await readBody(request);
				return sendJson(response, { slug: "mine" }, 201);
			}
			if (path === "/api/bundles/felipe/routing" && request.method === "GET") {
				return sendJson(response, {
					owner: "felipe",
					slug: "routing",
					title: "Routing skill",
					kind: "skill",
					latest_version: state.latestVersion,
					versions: [...state.filesByVersion.keys()].map((version) => ({ version })),
				});
			}
			const filesMatch = /^\/api\/bundles\/felipe\/routing\/versions\/([^/]+)\/files$/.exec(path);
			if (filesMatch) {
				const requested = filesMatch[1] === "latest" ? state.latestVersion : Number.parseInt(filesMatch[1], 10);
				const files = state.filesByVersion.get(requested);
				if (!files) return sendJson(response, { detail: "no such version" }, 404);
				return sendJson(
					response,
					files.map((file) => ({ path: file.path, content_b64: Buffer.from(file.content).toString("base64") })),
				);
			}
			const eventsMatch = /^\/api\/bundles\/([^/]+)\/([^/]+)\/events$/.exec(path);
			if (eventsMatch && request.method === "POST") {
				const body = await readBody(request);
				state.events.push({
					path: `${eventsMatch[1]}/${eventsMatch[2]}`,
					action: String(body.action),
					version: typeof body.version === "number" ? body.version : undefined,
				});
				response.writeHead(204);
				return response.end();
			}
			const versionsMatch = /^\/api\/bundles\/([^/]+)\/([^/]+)\/versions$/.exec(path);
			if (versionsMatch && request.method === "POST") {
				const body = await readBody(request);
				state.published.push({ path: `${versionsMatch[1]}/${versionsMatch[2]}`, body });
				return sendJson(response, { version: 1 }, 201);
			}
			return sendJson(response, { detail: `unhandled ${request.method} ${path}` }, 404);
		})();
	});

	servers.push(server);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return state;
}

beforeEach(async () => {
	vi.stubEnv("PHI_HUB_URL", "");
	root = mkdtempSync(join(tmpdir(), "phi-hub-import-"));
	agentDir = join(root, "agent");
	projectDir = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(projectDir, { recursive: true });
	hub = await startStubHub();
	await writeHubConfig(join(agentDir, "hub.json"), { url: hub.url, token: TOKEN, handle: "felipe" });
	env = createHubEnvironment(projectDir, agentDir);
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await Promise.all(
		servers.splice(0).map(
			(server) =>
				new Promise<void>((resolve) => {
					server.close(() => resolve());
					server.closeAllConnections();
				}),
		),
	);
	rmSync(root, { recursive: true, force: true });
});

function readSettings(): Record<string, unknown> {
	const path = join(agentDir, "settings.json");
	return existsSync(path) ? JSON.parse(readFileSync(path, "utf-8")) : {};
}

describe("hub import lifecycle", () => {
	it("materializes into the store and links exactly one packages entry", async () => {
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "dark", packages: ["npm:pi-skills"] }));

		const result = await importBundle(env, "felipe/routing");

		expect(result.version).toBe(1);
		expect(result.kinds).toEqual(["skills"]);
		expect(readFileSync(join(result.path, "skills/routing/SKILL.md"), "utf-8")).toContain("v1 skill");
		expect(await readProvenance(result.path)).toEqual({ owner: "felipe", slug: "routing", version: 1 });

		const settings = readSettings();
		expect(settings.packages).toEqual(["npm:pi-skills", result.path]);
		expect(settings.theme).toBe("dark");

		const state = await readHubState(env.paths.statePath);
		expect(state["felipe/routing"]).toMatchObject({
			version: 1,
			enabled: true,
			path: result.path,
			kinds: ["skills"],
		});
		expect(hub.events.at(-1)).toEqual({ path: "felipe/routing", action: "imported", version: 1 });
	});

	it("disable removes only the link, enable puts it back", async () => {
		const result = await importBundle(env, "felipe/routing");

		await setBundleEnabled(env, "felipe/routing", false);
		expect(readLinkedPackagePaths(env.storage)).toEqual([]);
		expect(existsSync(join(result.path, "skills/routing/SKILL.md"))).toBe(true);
		expect((await readHubState(env.paths.statePath))["felipe/routing"].enabled).toBe(false);
		expect(hub.events.at(-1)?.action).toBe("disabled");

		await setBundleEnabled(env, "felipe/routing", true);
		expect(readLinkedPackagePaths(env.storage)).toEqual([result.path]);
		expect((await readHubState(env.paths.statePath))["felipe/routing"].enabled).toBe(true);
		expect(hub.events.at(-1)?.action).toBe("enabled");
	});

	it("re-import repoints the entry and deletes the superseded version dir", async () => {
		const first = await importBundle(env, "felipe/routing");

		hub.latestVersion = 2;
		hub.filesByVersion.set(2, [{ path: "skills/routing/SKILL.md", content: "# Routing\nv2 skill\n" }]);
		const second = await importBundle(env, "felipe/routing");

		expect(second.version).toBe(2);
		expect(second.previousVersion).toBe(1);
		expect(existsSync(first.path)).toBe(false);
		expect(readLinkedPackagePaths(env.storage)).toEqual([second.path]);
		expect(readFileSync(join(second.path, "skills/routing/SKILL.md"), "utf-8")).toContain("v2 skill");
	});

	it("re-import of a disabled bundle stays disabled and unlinked", async () => {
		await importBundle(env, "felipe/routing");
		await setBundleEnabled(env, "felipe/routing", false);

		hub.latestVersion = 2;
		hub.filesByVersion.set(2, [{ path: "skills/routing/SKILL.md", content: "v2" }]);
		const second = await importBundle(env, "felipe/routing");

		expect(second.enabled).toBe(false);
		expect(readLinkedPackagePaths(env.storage)).toEqual([]);
	});

	it("honours a pinned version", async () => {
		hub.latestVersion = 2;
		hub.filesByVersion.set(2, [{ path: "skills/routing/SKILL.md", content: "v2" }]);
		const result = await importBundle(env, "felipe/routing@1");
		expect(result.version).toBe(1);
		expect(readFileSync(join(result.path, "skills/routing/SKILL.md"), "utf-8")).toContain("v1 skill");
	});

	it("remove unlinks, deletes the store, and drops the state row", async () => {
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:pi-skills"] }));
		const result = await importBundle(env, "felipe/routing");

		await removeBundle(env, "felipe/routing");

		expect(existsSync(result.path)).toBe(false);
		expect(existsSync(join(env.paths.bundlesDir, "felipe"))).toBe(false);
		expect(readSettings().packages).toEqual(["npm:pi-skills"]);
		expect(await readHubState(env.paths.statePath)).toEqual({});
		expect(hub.events.at(-1)?.action).toBe("removed");
	});

	it("rejects bundle files that try to escape the store", async () => {
		hub.filesByVersion.set(1, [{ path: "../../escape.md", content: "nope" }]);
		await expect(importBundle(env, "felipe/routing")).rejects.toThrow(/escapes the bundle store/);
	});

	it("sync repairs link drift and reports newer versions", async () => {
		const result = await importBundle(env, "felipe/routing");
		// Simulate the user hand-editing settings.json and dropping the entry.
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [] }));
		hub.latestVersion = 2;
		hub.filesByVersion.set(2, [{ path: "skills/routing/SKILL.md", content: "v2" }]);

		const rows = await syncBundles(env);

		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ key: "felipe/routing", version: 1, latestVersion: 2, updateAvailable: true });
		expect(rows[0].repaired).toEqual(["relinked"]);
		expect(readLinkedPackagePaths(env.storage)).toEqual([result.path]);
	});
});

describe("hub publish", () => {
	it("uploads the selected resources as base64 files", async () => {
		mkdirSync(join(agentDir, "skills", "review"), { recursive: true });
		writeFileSync(join(agentDir, "skills", "review", "SKILL.md"), "# Review\nBe strict.\n");

		const result = await publishBundle(env, {
			slug: "mine",
			title: "My review skill",
			description: "Review checklist",
			candidates: [
				{
					id: "skills/review",
					label: "skills/review",
					kind: "skills",
					target: "skills/review",
					sourcePath: join(agentDir, "skills", "review"),
				},
			],
		});

		expect(result).toMatchObject({ key: "felipe/mine", version: 1, fileCount: 1, kind: "skill" });
		const files = hub.published.at(-1)?.body.files as Array<{ path: string; content_b64: string }>;
		expect(files).toHaveLength(1);
		expect(files[0].path).toBe("skills/review/SKILL.md");
		expect(Buffer.from(files[0].content_b64, "base64").toString("utf-8")).toContain("Be strict.");
	});

	it("refuses to upload credential-shaped content", async () => {
		mkdirSync(join(agentDir, "skills", "leaky"), { recursive: true });
		writeFileSync(join(agentDir, "skills", "leaky", "SKILL.md"), "export KEY=sk-ant-api03-live\n");

		await expect(
			publishBundle(env, {
				slug: "leaky",
				title: "Leaky",
				description: "nope",
				candidates: [
					{
						id: "skills/leaky",
						label: "skills/leaky",
						kind: "skills",
						target: "skills/leaky",
						sourcePath: join(agentDir, "skills", "leaky"),
					},
				],
			}),
		).rejects.toThrow(/Refusing to publish/);
		expect(hub.published).toHaveLength(0);
	});
});
