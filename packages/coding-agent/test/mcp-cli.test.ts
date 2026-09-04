import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collectMcpStatus, loginMcpServer, logoutMcpServer } from "../src/extensions/mcp/cli.ts";
import { CredentialStore, MCP_AUTH_DIR_ENV_VAR } from "../src/extensions/mcp/oauth/store.ts";

let agentDir: string;
let authDir: string;
let previousAuthDir: string | undefined;
let servers: Server[];

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "phi-mcp-cli-agent-"));
	authDir = mkdtempSync(join(tmpdir(), "phi-mcp-cli-auth-"));
	previousAuthDir = process.env[MCP_AUTH_DIR_ENV_VAR];
	process.env[MCP_AUTH_DIR_ENV_VAR] = authDir;
	servers = [];
});

afterEach(async () => {
	await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
	vi.restoreAllMocks();
	if (previousAuthDir === undefined) delete process.env[MCP_AUTH_DIR_ENV_VAR];
	else process.env[MCP_AUTH_DIR_ENV_VAR] = previousAuthDir;
	rmSync(agentDir, { recursive: true, force: true });
	rmSync(authDir, { recursive: true, force: true });
});

function writeConfig(mcpServers: Record<string, unknown>): void {
	const path = join(agentDir, "mcp.json");
	writeFileSync(path, `${JSON.stringify({ mcpServers }, null, 2)}\n`, "utf8");
	chmodSync(path, 0o600);
}

async function startAuthorizedMcpServer(accessToken: string): Promise<{ url: string; requests: string[] }> {
	const requests: string[] = [];
	const server = createServer(async (request, response) => {
		requests.push(`${request.method} ${request.url}`);
		if (request.headers.authorization !== `Bearer ${accessToken}`) {
			response.writeHead(401, {
				"content-type": "application/json",
				"www-authenticate": 'Bearer resource_metadata="http://127.0.0.1/never-used"',
			});
			response.end(JSON.stringify({ error: "unauthorized" }));
			return;
		}
		let raw = "";
		for await (const chunk of request) raw += String(chunk);
		const message = JSON.parse(raw) as Record<string, unknown>;
		if (message.method === "notifications/initialized") {
			response.writeHead(202);
			response.end();
			return;
		}
		const result =
			message.method === "initialize"
				? {
						protocolVersion: "2025-06-18",
						capabilities: { tools: {} },
						serverInfo: { name: "test-mcp", version: "1.0.0" },
					}
				: { tools: [] };
		response.writeHead(200, { "content-type": "application/json" });
		response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address() as AddressInfo;
	return { url: `http://127.0.0.1:${address.port}/mcp`, requests };
}

describe("phi mcp control CLI", () => {
	it("returns the exact stable no-network status envelope", async () => {
		const endpoint = "https://monday.example/mcp";
		writeConfig({ monday: { type: "http", url: endpoint, auth: "oauth" } });
		const store = await CredentialStore.open(endpoint);
		await store.writeTokens({
			access_token: "stored-token",
			token_type: "Bearer",
			expires_at: Date.UTC(2026, 8, 4, 16, 0, 0),
		});
		const fetchSpy = vi.spyOn(globalThis, "fetch");

		await expect(collectMcpStatus(agentDir, { now: () => Date.UTC(2026, 8, 4, 15, 0, 0) })).resolves.toEqual({
			schema: 1,
			servers: [
				{
					name: "monday",
					transport: "http",
					enabled: true,
					authMode: "oauth",
					credential: "valid",
					expiresAt: "2026-09-04T16:00:00Z",
					needsLogin: false,
					loginInProgress: false,
				},
			],
		});
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("reuses a valid token for explicit login without starting OAuth", async () => {
		const fake = await startAuthorizedMcpServer("already-valid");
		writeConfig({
			demo: { type: "http", url: fake.url, auth: { mode: "oauth", browser: false } },
		});
		const store = await CredentialStore.open(fake.url);
		await store.writeTokens({
			access_token: "already-valid",
			token_type: "Bearer",
			expires_at: Date.now() + 600_000,
		});

		await expect(loginMcpServer(agentDir, "DEMO", 5_000)).resolves.toMatchObject({
			schema: 1,
			server: "demo",
			status: "ready",
			credential: "valid",
		});
		expect(fake.requests).toEqual(["POST /mcp", "POST /mcp", "POST /mcp"]);
	});

	it("logs out only the selected server's tokens and preserves its client registration", async () => {
		const firstUrl = "https://first.example/mcp";
		const secondUrl = "https://second.example/mcp";
		writeConfig({
			first: { type: "http", url: firstUrl, auth: "oauth" },
			second: { type: "http", url: secondUrl, auth: "oauth" },
		});
		const first = await CredentialStore.open(firstUrl);
		const second = await CredentialStore.open(secondUrl);
		await first.writeTokens({ access_token: "first-token" });
		await second.writeTokens({ access_token: "second-token" });
		await first.writeClientInfo({ client_id: "registered-client" });

		await expect(logoutMcpServer(agentDir, "FIRST")).resolves.toEqual({
			schema: 1,
			server: "first",
			loggedOut: true,
		});
		await expect(first.readTokens()).resolves.toBeUndefined();
		await expect(first.readClientInfo()).resolves.toMatchObject({ client_id: "registered-client" });
		await expect(second.readTokens()).resolves.toMatchObject({ access_token: "second-token" });
	});
});
