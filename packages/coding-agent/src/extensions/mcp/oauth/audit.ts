/**
 * Durable, secret-free audit trail for MCP OAuth.
 *
 * Why this exists: every interesting thing OAuth does — renewing a token,
 * finding another process already renewed it, having a refresh token refused,
 * opening a browser — happened only as a transient session notice. When someone
 * reports "it keeps asking me to log in", there was nothing left on disk to
 * explain which of those it was, in which process, or in what order. With a
 * dozen phi sessions sharing one credential store, the ordering across
 * processes *is* the diagnosis.
 *
 * What is recorded: endpoints, OAuth error codes, HTTP statuses, expiry times,
 * process ids, and short salted-free SHA-256 prefixes of tokens. A fingerprint
 * is one-way and truncated, so it cannot reconstruct a credential, but it is
 * stable enough to prove "process A refreshed, then process B presented the
 * token A had already rotated away".
 *
 * Never recorded: access tokens, refresh tokens, authorization codes, PKCE
 * verifiers, client secrets. `fingerprint()` is the only way a secret-derived
 * value reaches this file.
 */

import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { MCP_AUTH_DIR_ENV_VAR, MCP_REMOTE_CONFIG_DIR_ENV_VAR } from "./store.ts";

/** Override the log location, or set to `off`/`0`/`false` to record nothing. */
export const AUTH_LOG_ENV_VAR = "PHI_MCP_AUTH_LOG";

export const DEFAULT_AUTH_LOG_NAME = "oauth-events.jsonl";

/** Rotate rather than grow without bound; one previous generation is kept. */
export const AUTH_LOG_MAX_BYTES = 4 * 1024 * 1024;

export type OAuthAuditEventName =
	| "token.sent"
	| "token.expired"
	| "token.adopted"
	| "unauthorized"
	| "refresh.start"
	| "refresh.ok"
	| "refresh.failed"
	| "tokens.discarded"
	| "login.waiting"
	| "login.adopted"
	| "login.timeout"
	| "login.start"
	| "login.ok"
	| "login.failed"
	| "client.registered";

export interface OAuthAuditEvent {
	event: OAuthAuditEventName;
	server: string;
	/** Resource server URL; host and path only, never a query string. */
	serverUrl?: string;
	/** md5 key of the credential store entry, so two processes can be tied together. */
	key?: string;
	/** Directory the credentials were resolved to — a stale one is its own bug. */
	dir?: string;
	/** `expired` or `unauthorized`: what triggered a recovery. */
	mode?: string;
	accessToken?: string;
	refreshToken?: string;
	/** Fingerprint of the refresh token received back, to make rotation visible. */
	newRefreshToken?: string;
	rotated?: boolean;
	expiresAt?: string;
	/** Seconds of life the server granted, as reported. */
	expiresIn?: number;
	errorCode?: string;
	status?: number;
	detail?: string;
	waitedMs?: number;
}

export interface RecordedEvent extends OAuthAuditEvent {
	ts: string;
	pid: number;
}

/** One-way, truncated: enough to correlate, useless as a credential. */
export function fingerprint(secret: string | undefined): string | undefined {
	if (!secret) return undefined;
	return createHash("sha256").update(secret).digest("hex").slice(0, 12);
}

/** Resolve the log path, or undefined when logging is switched off. */
export function auditLogPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const configured = env[AUTH_LOG_ENV_VAR]?.trim();
	if (configured && ["off", "0", "false", "no"].includes(configured.toLowerCase())) return undefined;
	if (configured) return configured;
	const base = env[MCP_AUTH_DIR_ENV_VAR] ?? env[MCP_REMOTE_CONFIG_DIR_ENV_VAR] ?? join(homedir(), ".mcp-auth");
	return join(base, DEFAULT_AUTH_LOG_NAME);
}

/**
 * Append one event. Synchronous and best-effort by design: an OAuth failure is
 * exactly when the process may be about to exit, and a diagnostic that loses the
 * last line before a crash is the line that mattered. Never throws — a broken
 * log must not break a session.
 */
export function recordOAuthEvent(event: OAuthAuditEvent, env: NodeJS.ProcessEnv = process.env): void {
	const path = auditLogPath(env);
	if (!path) return;
	const record: RecordedEvent = { ts: new Date().toISOString(), pid: process.pid, ...event };
	try {
		const directory = path.slice(0, Math.max(path.lastIndexOf("/"), 0)) || ".";
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		rotateIfLarge(path);
		appendFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
	} catch {
		// Diagnostics are never worth failing a session for.
	}
}

function rotateIfLarge(path: string): void {
	try {
		if (statSync(path).size < AUTH_LOG_MAX_BYTES) return;
		renameSync(path, `${path}.1`);
	} catch {
		// Missing file is the normal first-write case.
	}
}

export interface ReadOAuthEventsOptions {
	/** Only this server, matched case-insensitively. */
	server?: string;
	/** Most recent events to return. */
	limit?: number;
	/** Epoch milliseconds; events older than this are dropped. */
	since?: number;
	env?: NodeJS.ProcessEnv;
}

/**
 * Read back the trail, newest last. Both generations are read so a rotation in
 * the middle of the window under investigation does not hide half of it.
 */
export async function readOAuthEvents(options: ReadOAuthEventsOptions = {}): Promise<RecordedEvent[]> {
	const path = auditLogPath(options.env ?? process.env);
	if (!path) return [];
	const contents = await Promise.all([
		readFile(`${path}.1`, "utf8").catch(() => ""),
		readFile(path, "utf8").catch(() => ""),
	]);
	const events: RecordedEvent[] = [];
	for (const line of contents.join("").split("\n")) {
		if (!line.trim()) continue;
		const parsed = parseEvent(line);
		if (!parsed) continue;
		if (options.server && parsed.server?.toLowerCase() !== options.server.toLowerCase()) continue;
		if (options.since !== undefined && Date.parse(parsed.ts) < options.since) continue;
		events.push(parsed);
	}
	return options.limit === undefined ? events : events.slice(-options.limit);
}

/** A half-written last line is normal with concurrent writers; skip it rather than failing the read. */
function parseEvent(line: string): RecordedEvent | undefined {
	try {
		const value: unknown = JSON.parse(line);
		if (!value || typeof value !== "object") return undefined;
		const record = value as RecordedEvent;
		return typeof record.ts === "string" && typeof record.event === "string" ? record : undefined;
	} catch {
		return undefined;
	}
}

/** Strip query and fragment: an authorization URL can carry a code or a verifier. */
export function safeUrl(url: string | undefined): string | undefined {
	if (!url) return undefined;
	try {
		const parsed = new URL(url);
		return `${parsed.origin}${parsed.pathname}`;
	} catch {
		return undefined;
	}
}
