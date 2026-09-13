import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	AUTH_LOG_ENV_VAR,
	auditLogPath,
	DEFAULT_AUTH_LOG_NAME,
	fingerprint,
	readOAuthEvents,
	recordOAuthEvent,
	safeUrl,
} from "../src/extensions/mcp/oauth/audit.ts";

let dir: string;
let logPath: string;
const saved: Record<string, string | undefined> = {};

const ENV_KEYS = [AUTH_LOG_ENV_VAR, "PHI_MCP_AUTH_DIR", "MCP_REMOTE_CONFIG_DIR"];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "phi-mcp-audit-"));
	logPath = join(dir, "events.jsonl");
	for (const key of ENV_KEYS) saved[key] = process.env[key];
	for (const key of ENV_KEYS) delete process.env[key];
	process.env[AUTH_LOG_ENV_VAR] = logPath;
});

afterEach(() => {
	for (const key of ENV_KEYS) {
		if (saved[key] === undefined) delete process.env[key];
		else process.env[key] = saved[key];
	}
	rmSync(dir, { recursive: true, force: true });
});

describe("oauth audit log", () => {
	it("appends events as JSON lines with a timestamp and pid", async () => {
		recordOAuthEvent({ event: "refresh.start", server: "monday", refreshToken: fingerprint("secret-refresh") });
		recordOAuthEvent({ event: "refresh.ok", server: "monday", rotated: true });

		const events = await readOAuthEvents();
		expect(events.map((event) => event.event)).toEqual(["refresh.start", "refresh.ok"]);
		expect(events[0]?.pid).toBe(process.pid);
		expect(Number.isNaN(Date.parse(events[0]?.ts ?? ""))).toBe(false);
		expect(events[1]?.rotated).toBe(true);
	});

	it("never writes a raw secret, only a short one-way fingerprint", async () => {
		recordOAuthEvent({
			event: "refresh.ok",
			server: "gws",
			refreshToken: fingerprint("super-secret-refresh-token"),
			newRefreshToken: fingerprint("rotated-refresh-token"),
		});

		const raw = readFileSync(logPath, "utf8");
		expect(raw).not.toContain("super-secret-refresh-token");
		expect(raw).not.toContain("rotated-refresh-token");
		const events = await readOAuthEvents();
		expect(events[0]?.refreshToken).toHaveLength(12);
		expect(events[0]?.refreshToken).toBe(fingerprint("super-secret-refresh-token"));
		expect(events[0]?.refreshToken).not.toBe(events[0]?.newRefreshToken);
	});

	it("writes the log readable only by its owner", () => {
		recordOAuthEvent({ event: "login.ok", server: "serval" });
		expect(statSync(logPath).mode & 0o077).toBe(0);
	});

	it("filters by server, age, and count", async () => {
		recordOAuthEvent({ event: "login.ok", server: "monday" });
		recordOAuthEvent({ event: "login.ok", server: "serval" });
		recordOAuthEvent({ event: "refresh.ok", server: "serval" });

		expect((await readOAuthEvents({ server: "SERVAL" })).map((event) => event.event)).toEqual([
			"login.ok",
			"refresh.ok",
		]);
		expect(await readOAuthEvents({ limit: 1 })).toHaveLength(1);
		expect(await readOAuthEvents({ since: Date.now() + 60_000 })).toHaveLength(0);
	});

	it("skips a corrupt line rather than losing the whole trail", async () => {
		recordOAuthEvent({ event: "login.ok", server: "monday" });
		writeFileSync(logPath, `${readFileSync(logPath, "utf8")}{"ts":"broken\n`, "utf8");
		recordOAuthEvent({ event: "refresh.ok", server: "monday" });

		expect((await readOAuthEvents()).map((event) => event.event)).toEqual(["login.ok", "refresh.ok"]);
	});

	it("reads the rotated generation as well as the current one", async () => {
		writeFileSync(`${logPath}.1`, `{"ts":"2026-09-01T00:00:00.000Z","pid":1,"event":"login.ok","server":"old"}\n`);
		recordOAuthEvent({ event: "refresh.ok", server: "new" });

		expect((await readOAuthEvents()).map((event) => event.server)).toEqual(["old", "new"]);
	});

	it("records nothing when logging is switched off", async () => {
		process.env[AUTH_LOG_ENV_VAR] = "off";
		recordOAuthEvent({ event: "login.ok", server: "monday" });

		expect(auditLogPath()).toBeUndefined();
		expect(await readOAuthEvents()).toEqual([]);
	});

	it("defaults into the credential store directory", () => {
		delete process.env[AUTH_LOG_ENV_VAR];
		process.env.PHI_MCP_AUTH_DIR = dir;
		expect(auditLogPath()).toBe(join(dir, DEFAULT_AUTH_LOG_NAME));
	});

	it("strips query and fragment from a recorded URL", () => {
		expect(safeUrl("https://example.com/mcp?code=abc#state=xyz")).toBe("https://example.com/mcp");
		expect(safeUrl("not a url")).toBeUndefined();
	});

	it("survives an unwritable log without throwing", () => {
		process.env[AUTH_LOG_ENV_VAR] = join(dir, "missing-dir\0bad", "events.jsonl");
		expect(() => recordOAuthEvent({ event: "login.ok", server: "monday" })).not.toThrow();
	});
});
