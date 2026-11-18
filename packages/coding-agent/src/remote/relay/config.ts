/**
 * Heliograph identity and settings of this hub: `relay.json` in the remote directory (0600, written
 * atomically, never the keychain). Contract §2.
 *
 * ```json
 * { "version": 1, "enabled": true,
 *   "hubKey": { "priv": "<b64u 32B X25519>", "pub": "<b64u 32B>" },
 *   "hubSecret": "<b64u 32B>", "phoneKey": "<b64u 32B>",
 *   "person": "farce",            // only when set with `phi remote relay person`
 *   "urls": ["https://<personal>", "https://<root>"],
 *   "urlsPinned": true }          // only when set with `phi remote relay urls`
 * ```
 *
 * Created on the hub's first start (or the first `phi remote relay ...`). The relay is on unless
 * `enabled` is false or the hub runs with `PHI_REMOTE_RELAY=0`.
 */

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { userInfo } from "node:os";
import { x25519 } from "@noble/curves/ed25519.js";
import { readJsonFile, writeJsonFile } from "../hub/files.ts";
import { relayJsonPath } from "../paths.ts";
import { DEFAULT_RELAY_ROOT_URLS, isPlaceholderRelayUrl } from "./defaults.ts";

export interface RelayConfig {
	version: 1;
	enabled: boolean;
	hubKey: { priv: string; pub: string };
	hubSecret: string;
	phoneKey: string;
	/** Explicit person handle (`phi remote relay person`); otherwise resolved at every start. */
	person?: string;
	/** Relay base URLs, personal first, root last. Learned from the root unless `urlsPinned`. */
	urls: string[];
	/** `urls` were set by hand: never replace them with what the relay says. */
	urlsPinned?: boolean;
}

export type PersonSource = "env" | "relay.json" | "git" | "os";

export function b64u(bytes: Uint8Array): string {
	return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64url");
}

export function fromB64u(text: string): Uint8Array {
	return new Uint8Array(Buffer.from(text, "base64url"));
}

/** `b64u(sha256(decoded bytes))`: how the relay stores `hubSecret` and `phoneKey` (contract §2). */
export function sha256OfB64u(value: string): string {
	return createHash("sha256").update(fromB64u(value)).digest("base64url");
}

const B64U_32 = /^[A-Za-z0-9_-]{43}$/;

function isKey(value: unknown): value is string {
	return typeof value === "string" && B64U_32.test(value) && fromB64u(value).length === 32;
}

/** A relay base URL: http(s), no credentials, no query; trailing slashes removed. Undefined when invalid. */
export function normalizeRelayUrl(input: string): string | undefined {
	let url: URL;
	try {
		url = new URL(input.trim());
	} catch {
		return undefined;
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
	if (url.username || url.password || url.search || url.hash) return undefined;
	return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
}

function parseConfig(raw: unknown): RelayConfig | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const c = raw as Record<string, unknown>;
	const hubKey = c.hubKey as Record<string, unknown> | undefined;
	if (c.version !== 1 || !hubKey || !isKey(hubKey.priv) || !isKey(hubKey.pub)) return undefined;
	if (!isKey(c.hubSecret) || !isKey(c.phoneKey)) return undefined;
	const urls = Array.isArray(c.urls)
		? [
				...new Set(
					c.urls
						.map((u) => (typeof u === "string" ? normalizeRelayUrl(u) : undefined))
						.filter((u) => u !== undefined),
				),
			]
		: [];
	const person = typeof c.person === "string" ? sanitizeHandle(c.person) : undefined;
	return {
		version: 1,
		enabled: c.enabled !== false,
		hubKey: { priv: hubKey.priv, pub: hubKey.pub },
		hubSecret: c.hubSecret,
		phoneKey: c.phoneKey,
		...(person ? { person } : {}),
		urls,
		...(c.urlsPinned === true && urls.length > 0 ? { urlsPinned: true } : {}),
	};
}

/** relay.json, or undefined when it is missing or unreadable. */
export function readRelayConfig(path = relayJsonPath()): RelayConfig | undefined {
	return parseConfig(readJsonFile<unknown>(path));
}

export function writeRelayConfig(config: RelayConfig, path = relayJsonPath()): void {
	writeJsonFile(path, config);
}

/** A fresh identity: X25519 hub key, random hub secret and phone key. */
export function newRelayConfig(): RelayConfig {
	const priv = x25519.utils.randomSecretKey();
	const pub = x25519.getPublicKey(priv);
	return {
		version: 1,
		enabled: true,
		hubKey: { priv: b64u(priv), pub: b64u(pub) },
		hubSecret: randomBytes(32).toString("base64url"),
		phoneKey: randomBytes(32).toString("base64url"),
		urls: [...DEFAULT_RELAY_ROOT_URLS],
	};
}

/**
 * relay.json, created when missing. A file that exists but does not parse is replaced (its keys are
 * unusable anyway); `onReplaced` is told so the hub can log it.
 */
export function loadOrCreateRelayConfig(
	path = relayJsonPath(),
	onReplaced?: (why: string) => void,
): { config: RelayConfig; created: boolean } {
	const raw = readJsonFile<unknown>(path);
	const parsed = parseConfig(raw);
	if (parsed) return { config: parsed, created: false };
	if (raw !== undefined) onReplaced?.("relay.json was unreadable; created a new relay identity");
	const config = newRelayConfig();
	writeRelayConfig(config, path);
	return { config, created: true };
}

/** `PHI_REMOTE_RELAY=0` (or false/off/no) turns the relay off for this process. */
export function relayDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env.PHI_REMOTE_RELAY?.trim().toLowerCase();
	return value === "0" || value === "false" || value === "off" || value === "no";
}

export function relayEnabled(config: RelayConfig | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
	return !relayDisabledByEnv(env) && config?.enabled !== false;
}

/** Lowercase `[a-z0-9-]`, other characters folded to `-`, at most 63; undefined when nothing is left. */
export function sanitizeHandle(input: string): string | undefined {
	const handle = input
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 63)
		.replace(/-$/, "");
	return handle || undefined;
}

export interface PersonDeps {
	env?: NodeJS.ProcessEnv;
	/** `git config --global user.email`, or undefined. */
	gitEmail?: () => string | undefined;
	osUser?: () => string | undefined;
}

function defaultGitEmail(): string | undefined {
	try {
		return execFileSync("git", ["config", "--global", "user.email"], {
			encoding: "utf8",
			timeout: 2000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	} catch {
		return undefined;
	}
}

function defaultOsUser(): string | undefined {
	try {
		return userInfo().username;
	} catch {
		return process.env.USER ?? process.env.LOGNAME;
	}
}

/**
 * The person handle (contract §2), first hit wins: `PHI_REMOTE_PERSON`; relay.json `person`; the
 * local part of `git config --global user.email` when it ends in `@exowatt.com`; the OS username.
 * (Devboxes expose no owner file; their Linux user is the owner's email local part, so the OS
 * username already names the owner there.)
 */
export function resolvePerson(
	config: Pick<RelayConfig, "person"> | undefined,
	deps: PersonDeps = {},
): { person: string; source: PersonSource } {
	const env = deps.env ?? process.env;
	const fromEnv = env.PHI_REMOTE_PERSON ? sanitizeHandle(env.PHI_REMOTE_PERSON) : undefined;
	if (fromEnv) return { person: fromEnv, source: "env" };
	if (config?.person) return { person: config.person, source: "relay.json" };
	const email = (deps.gitEmail ?? defaultGitEmail)()?.trim().toLowerCase();
	const match = email ? /^([^@\s]+)@exowatt\.com$/.exec(email) : null;
	const fromGit = match ? sanitizeHandle(match[1]) : undefined;
	if (fromGit) return { person: fromGit, source: "git" };
	const fromOs = sanitizeHandle((deps.osUser ?? defaultOsUser)() ?? "");
	return { person: fromOs ?? "unknown", source: "os" };
}

/**
 * The URLs to use now: pinned ones as they are; otherwise the learned ones (placeholders dropped)
 * with the built-in root(s) last, so a stale cache never hides the real root.
 */
export function effectiveRelayUrls(config: Pick<RelayConfig, "urls" | "urlsPinned">): string[] {
	if (config.urlsPinned && config.urls.length > 0) return [...config.urls];
	const learned = config.urls.filter((url) => !isPlaceholderRelayUrl(url));
	return [...new Set([...learned, ...DEFAULT_RELAY_ROOT_URLS.map((u) => normalizeRelayUrl(u) ?? u)])];
}

/** The built-in root URL(s) and anything learned that is not a personal URL. */
export function rootRelayUrls(): string[] {
	return DEFAULT_RELAY_ROOT_URLS.map((u) => normalizeRelayUrl(u) ?? u);
}
