import { createHash, createHmac } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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

	it("filters by server, and keeps the newest events rather than the oldest", async () => {
		recordOAuthEvent({ event: "login.ok", server: "monday" });
		recordOAuthEvent({ event: "login.ok", server: "serval" });
		recordOAuthEvent({ event: "refresh.ok", server: "serval" });

		expect((await readOAuthEvents({ server: "SERVAL" })).map((event) => event.event)).toEqual([
			"login.ok",
			"refresh.ok",
		]);
		// A limit keeps the most recent, which is the end of the file: returning the
		// oldest would pass a bare length check while showing the wrong evidence.
		const limited = await readOAuthEvents({ limit: 1 });
		expect(limited).toHaveLength(1);
		expect(limited[0]?.event).toBe("refresh.ok");
		expect(limited[0]?.server).toBe("serval");
	});

	it("drops events older than the cutoff and keeps newer ones", async () => {
		writeFileSync(
			logPath,
			`{"ts":"2026-09-01T00:00:00.000Z","pid":1,"event":"login.ok","server":"old"}\n` +
				`{"ts":"2026-09-30T00:00:00.000Z","pid":1,"event":"refresh.ok","server":"new"}\n`,
			"utf8",
		);

		const cutoff = Date.parse("2026-09-15T00:00:00.000Z");
		expect((await readOAuthEvents({ since: cutoff })).map((event) => event.server)).toEqual(["new"]);
		expect((await readOAuthEvents({ since: Date.parse("2026-08-01T00:00:00.000Z") })).map((e) => e.server)).toEqual([
			"old",
			"new",
		]);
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

		// Read with logging back on: asserting emptiness while reads are also
		// disabled would pass even if the event had been written.
		process.env[AUTH_LOG_ENV_VAR] = logPath;
		expect(existsSync(logPath)).toBe(false);
		expect(await readOAuthEvents()).toEqual([]);
	});

	it("tightens the permissions of a log that already existed world-readable", () => {
		writeFileSync(logPath, "", { mode: 0o644 });
		chmodSync(logPath, 0o644);
		recordOAuthEvent({ event: "login.ok", server: "monday" });

		expect(statSync(logPath).mode & 0o077).toBe(0);
	});

	it("never falls back to a known key when the key file is empty or half-written", () => {
		// A racing creator can leave a zero-length or short file behind. Adopting it
		// would make every fingerprint an HMAC under a key the reader can guess,
		// which is the offline verifier the key was introduced to remove.
		writeFileSync(`${logPath}.key`, Buffer.alloc(0), { mode: 0o600 });
		const withEmpty = fingerprint("123456");
		expect(withEmpty).not.toBe(createHmac("sha256", Buffer.alloc(0)).update("123456").digest("hex").slice(0, 12));
		expect(withEmpty).not.toBe(createHash("sha256").update("123456").digest("hex").slice(0, 12));
	});

	it("writes no key file at all when recording is switched off", () => {
		// Otherwise a `.key` lands in whatever the process's working directory is.
		const cwdKey = join(process.cwd(), ".key");
		process.env[AUTH_LOG_ENV_VAR] = "off";
		expect(fingerprint("123456")).toBeDefined();
		expect(existsSync(cwdKey)).toBe(false);
	});

	it("keeps a truncated rotated generation from swallowing the next file's first event", async () => {
		// Generations are parsed separately: joined, a partial last line would glue
		// itself onto a good one and take a real event down with it.
		writeFileSync(
			`${logPath}.1`,
			`{"ts":"2026-09-01T00:00:00.000Z","pid":1,"event":"login.ok","server":"old"}\n{"ts":"2026`,
		);
		writeFileSync(logPath, `{"ts":"2026-09-02T00:00:00.000Z","pid":1,"event":"refresh.ok","server":"new"}\n`);

		expect((await readOAuthEvents()).map((event) => event.server)).toEqual(["old", "new"]);
	});

	it("keys fingerprints with a machine-local secret, so they are not an offline verifier", async () => {
		// A bare hash of a low-entropy credential could be brute-forced by anyone
		// holding the log; with a key file they cannot even check a guess.
		const lowEntropy = "123456";
		expect(fingerprint(lowEntropy)).not.toBe(createHash("sha256").update(lowEntropy).digest("hex").slice(0, 12));
		expect(existsSync(`${logPath}.key`)).toBe(true);
		expect(statSync(`${logPath}.key`).mode & 0o077).toBe(0);
		// Stable within the machine, which is what cross-process correlation needs.
		expect(fingerprint(lowEntropy)).toBe(fingerprint(lowEntropy));
	});

	it("defaults into the credential store directory", () => {
		delete process.env[AUTH_LOG_ENV_VAR];
		process.env.PHI_MCP_AUTH_DIR = dir;
		expect(auditLogPath()).toBe(join(dir, DEFAULT_AUTH_LOG_NAME));
	});

	it("records only the origin, because a token can sit in the path too", () => {
		expect(safeUrl("https://example.com/mcp?code=abc#state=xyz")).toBe("https://example.com");
		expect(safeUrl("https://example.com/mcp/sk-live-SECRET")).toBe("https://example.com");
		expect(safeUrl("not a url")).toBeUndefined();
	});

	it("survives an unwritable log without throwing", () => {
		process.env[AUTH_LOG_ENV_VAR] = join(dir, "missing-dir\0bad", "events.jsonl");
		expect(() => recordOAuthEvent({ event: "login.ok", server: "monday" })).not.toThrow();
	});
});
