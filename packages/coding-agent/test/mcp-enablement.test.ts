import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadBridgeConfig, serverConfigFingerprint } from "../src/extensions/mcp/config.ts";
import {
	enablementConfigKey,
	enablementPath,
	loadEnablementRecords,
	MCP_ENABLEMENT_VERSION,
	readEnablement,
	writeEnablement,
} from "../src/extensions/mcp/enablement.ts";

let agentDir: string;
let configPath: string;
let previousConfigPath: string | undefined;

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "phi-mcp-enablement-"));
	configPath = join(agentDir, "mcp.json");
	previousConfigPath = process.env.PHI_MCP_CONFIG;
	process.env.PHI_MCP_CONFIG = configPath;
});

afterEach(() => {
	if (previousConfigPath === undefined) delete process.env.PHI_MCP_CONFIG;
	else process.env.PHI_MCP_CONFIG = previousConfigPath;
	try {
		chmodSync(agentDir, 0o755);
	} catch {
		// The temporary directory may already have been removed by a failed test.
	}
	rmSync(agentDir, { recursive: true, force: true });
});

function writeConfig(servers: Record<string, unknown>): string {
	const raw = `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`;
	writeFileSync(configPath, raw, { encoding: "utf8", mode: 0o600 });
	return raw;
}

function fingerprint(name: string, entry: Record<string, unknown>): string {
	return serverConfigFingerprint(name, entry);
}

describe("MCP enablement sidecar", () => {
	it("writes only redacted state with mode 0600 and leaves mcp.json byte-for-byte unchanged", async () => {
		const entry = {
			type: "stdio",
			command: "mcp-server",
			args: ["serve", "literal-secret"],
			env: { API_TOKEN: "resolved-secret" },
		};
		const original = writeConfig({ demo: entry });
		const fp = fingerprint("demo", entry);

		await writeEnablement(agentDir, configPath, "demo", fp, false);

		expect(readFileSync(configPath, "utf8")).toBe(original);
		const sidecar = readFileSync(enablementPath(agentDir), "utf8");
		expect(statSync(enablementPath(agentDir)).mode & 0o777).toBe(0o600);
		expect(sidecar).toContain(`"version": ${MCP_ENABLEMENT_VERSION}`);
		expect(sidecar).not.toContain(configPath);
		expect(sidecar).not.toContain("mcp-server");
		expect(sidecar).not.toContain("literal-secret");
		expect(sidecar).not.toContain("resolved-secret");
		expect(await readEnablement(agentDir, configPath, "demo", fp)).toBe(false);
	});

	it("serializes concurrent updates without losing records", async () => {
		const first = { type: "http", url: "https://one.example.test/mcp" };
		const second = { type: "http", url: "https://two.example.test/mcp" };
		writeConfig({ first, second });
		await Promise.all([
			writeEnablement(agentDir, configPath, "first", fingerprint("first", first), false),
			writeEnablement(agentDir, configPath, "second", fingerprint("second", second), true),
		]);

		const records = await loadEnablementRecords(agentDir);
		expect(records).toHaveLength(2);
		expect(records.map((record) => record.serverName).sort()).toEqual(["first", "second"]);
	});

	it("enables raw-disabled entries only through a matching override and avoids missing-env interpolation while disabled", async () => {
		const entry = { type: "stdio", command: "$MCP_MISSING_COMMAND" };
		writeConfig({ demo: { ...entry, disabled: true } });
		const fp = fingerprint("demo", entry);

		const disabled = await loadBridgeConfig(agentDir);
		expect(disabled.servers).toEqual([]);
		expect(disabled.manifest).toMatchObject([
			{ name: "demo", enabled: false, rawDisabled: true, transport: "stdio" },
		]);
		expect(disabled.manifest[0]?.error).toBeUndefined();

		await writeEnablement(agentDir, configPath, "demo", fp, true);
		const enabled = await loadBridgeConfig(agentDir);
		expect(enabled.servers).toEqual([]);
		expect(enabled.manifest[0]).toMatchObject({ name: "demo", enabled: true, rawDisabled: true });
		expect(enabled.manifest[0]?.error).toContain("MCP_MISSING_COMMAND");

		await writeEnablement(agentDir, configPath, "demo", fp, false);
		const disabledAgain = await loadBridgeConfig(agentDir);
		expect(disabledAgain.manifest[0]).toMatchObject({ name: "demo", enabled: false, rawDisabled: true });
		expect(disabledAgain.manifest[0]?.error).toBeUndefined();
	});

	it("supports default-enabled disable, ignores structural fingerprint changes, and preserves secret rotation", async () => {
		const original = {
			type: "http",
			url: "https://mcp.example.test/mcp?token=first",
			headers: { Authorization: "Bearer first-secret" },
			args: ["-pfirst-password", "--token=first-token", "first-positional-secret"],
		};
		writeConfig({ demo: original });
		const originalFingerprint = fingerprint("demo", original);
		await writeEnablement(agentDir, configPath, "demo", originalFingerprint, false);
		expect((await loadBridgeConfig(agentDir)).servers).toEqual([]);

		const rotated = {
			...original,
			url: "https://mcp.example.test/mcp?token=rotated",
			headers: { Authorization: "Bearer rotated-secret" },
			args: ["-protated-password", "--token=rotated-token", "rotated-positional-secret"],
		};
		writeConfig({ demo: rotated });
		const rotatedConfig = await loadBridgeConfig(agentDir);
		expect(fingerprint("demo", rotated)).toBe(originalFingerprint);
		expect(rotatedConfig.servers).toEqual([]);

		const changed = { ...rotated, url: "https://other.example.test/mcp" };
		writeConfig({ demo: changed });
		const changedConfig = await loadBridgeConfig(agentDir);
		expect(changedConfig.servers).toHaveLength(1);
		expect(changedConfig.manifest[0]?.enabled).toBe(true);
	});

	it("fails safely when the sidecar is malformed", async () => {
		const entry = { type: "http", url: "https://mcp.example.test/mcp" };
		writeConfig({ demo: entry });
		writeFileSync(enablementPath(agentDir), "not json", { encoding: "utf8", mode: 0o600 });
		const config = await loadBridgeConfig(agentDir);
		expect(config.servers).toHaveLength(1);
		expect(config.manifest[0]?.enabled).toBe(true);
	});

	it("uses the resolved alternate config path only in the hash", async () => {
		const alternate = join(agentDir, "alternate-mcp.json");
		const entry = { type: "http", url: "https://mcp.example.test/mcp" };
		const raw = `${JSON.stringify({ mcpServers: { demo: entry } })}\n`;
		writeFileSync(alternate, raw, { encoding: "utf8", mode: 0o600 });
		process.env.PHI_MCP_CONFIG = alternate;
		const fp = fingerprint("demo", entry);
		await writeEnablement(agentDir, alternate, "demo", fp, false);

		expect(await readEnablement(agentDir, alternate, "demo", fp)).toBe(false);
		expect(readFileSync(alternate, "utf8")).toBe(raw);
		expect(readFileSync(enablementPath(agentDir), "utf8")).not.toContain(alternate);
		expect(enablementConfigKey(alternate, "demo", fp)).toMatch(/^[a-f0-9]{64}$/);
	});
});
