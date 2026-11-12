/**
 * phi: spend attribution context.
 *
 * Problem: the LiteLLM gateway's SpendLogs and phi's own telemetry could only split spend by
 * person x day x model. A row carried the key alias and the model, but no repo, P3 thread, phi
 * session, or main-vs-subagent signal, so "what did this thread cost" had no answer.
 *
 * This module computes one attribution context per process and is the single source for both
 * consumers: the gateway request headers (`buildGatewayAttributionHeaders`) and the builtin
 * telemetry extension (`extensions/telemetry`). Subagents inherit the root session and the
 * client surface through env (`attributionChildEnv`).
 *
 * It never carries prompt or content data, absolute paths, or secrets: the repo is reduced to
 * `owner/name` (credentials in a remote URL are dropped), and every value is sanitised and
 * length-capped. Every resolution step fails open.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { getAgentDir, VERSION } from "../config.ts";

/** Origin of the Exowatt LiteLLM gateway. Attribution headers go to this origin only. */
export const EXOWATT_GATEWAY_ORIGIN = "https://llm.dev.exowatt.com";

/** Env propagated from a phi parent to its subagent children. */
export const ROOT_SESSION_ENV = "PHI_ROOT_SESSION_ID";
/** Explicit client surface. P3 sets `p3`; parents pass theirs on to subagents. */
export const CLIENT_ENV = "PHI_CLIENT";
/** `0` turns gateway attribution headers off. */
export const GATEWAY_ATTRIBUTION_ENV = "PHI_GATEWAY_ATTRIBUTION";

/** Version of the `x-litellm-spend-logs-metadata` shape, so a query can tell shapes apart. */
export const ATTRIBUTION_SCHEMA_VERSION = 1;

export type AttributionClient = "p3" | "forca" | "tui" | "rpc" | "print" | (string & {});
export type AttributionAppMode = "interactive" | "print" | "json" | "rpc";

/** Fields that are fixed for the life of a process. */
export interface StaticAttribution {
	/** `owner/name` of the cwd's repo (worktrees resolve to their parent), else the cwd basename. */
	repo?: string;
	branch?: string;
	/** `P3_PROJECT_ID`. */
	project?: string;
	/** `P3_THREAD_ID`. */
	p3Thread?: string;
	agent: "main" | "subagent";
	subagentName?: string;
	client: AttributionClient;
	host?: string;
	/** Canonical user email; see `resolveAttributionUser`. */
	user?: string;
	/** Root session inherited from a parent (subagents only). */
	inheritedRootSession?: string;
	phiVersion: string;
}

/** The full context for one request or signal. */
export interface AttributionContext extends StaticAttribution {
	session?: string;
	/** Top-level session: the inherited root for subagents, else this session. */
	rootSession?: string;
}

type Env = Readonly<Record<string, string | undefined>>;

export interface GitFacts {
	/** Effective `remote.origin.url`. */
	originUrl?: string;
	branch?: string;
	/** Absolute common git dir; its parent is the main checkout, also for linked worktrees. */
	commonGitDir?: string;
	/** `user.email` per config scope, in git's precedence order (system, global, local, worktree). */
	emails: Array<{ scope: string; email: string }>;
}

export interface AttributionInputs {
	env: Env;
	cwd: string;
	appMode?: AttributionAppMode;
	git?: GitFacts;
	/** Email cached by `/hub login` (Google SSO, so an Exowatt identity). */
	hubEmail?: string;
	host?: string;
}

const MAX_VALUE_LENGTH = 128;
const CONTROL_OR_NON_ASCII = /[^\x20-\x7e]/gu;

/** Printable ASCII only, trimmed, capped. Header-safe and label-safe. */
export function cleanAttributionValue(value: string | undefined, max = MAX_VALUE_LENGTH): string | undefined {
	if (typeof value !== "string") return undefined;
	const cleaned = value.replace(CONTROL_OR_NON_ASCII, "").trim();
	if (!cleaned) return undefined;
	return cleaned.length > max ? cleaned.slice(0, max) : cleaned;
}

/**
 * `owner/name` from a git remote URL. Only the last two path segments survive, so a credential
 * embedded in the URL (`https://user:token@host/...`) or the host itself never leaks.
 */
export function repoFromRemoteUrl(url: string | undefined): string | undefined {
	if (!url) return undefined;
	let path = url.trim();
	const scpLike = /^[^/@:]+@[^/:]+:(.+)$/u.exec(path);
	if (scpLike) {
		path = scpLike[1];
	} else {
		try {
			path = new URL(path).pathname;
		} catch {
			// A local path remote: keep only its last segments below.
		}
	}
	const parts = path
		.replace(/\.git\/?$/u, "")
		.split("/")
		.filter((part) => part.length > 0 && part !== "." && part !== "..");
	if (parts.length === 0) return undefined;
	const tail = parts.slice(-2).join("/");
	return cleanAttributionValue(tail.replace(/[^A-Za-z0-9._/-]/gu, ""));
}

function isExowattEmail(email: string | undefined): email is string {
	return typeof email === "string" && /@exowatt\.com$/iu.test(email.trim());
}

/**
 * Who is spending. One person used to split across `tchild@exowatt.com`, a personal git email,
 * and `$USER`, because the only source was the cwd's git `user.email`. Order:
 *   1. `PHI_USER_EMAIL` (explicit), then the legacy `PHI_OTEL_USER` override
 *   2. an @exowatt.com identity phi already has: the hub login email, else an @exowatt.com
 *      git email from any config scope (a repo-local personal email no longer wins over it)
 *   3. the effective git email
 *   4. `$USER`
 */
export function resolveAttributionUser(
	inputs: Pick<AttributionInputs, "env" | "git" | "hubEmail">,
): string | undefined {
	const { env, git, hubEmail } = inputs;
	const explicit = cleanAttributionValue(env.PHI_USER_EMAIL) ?? cleanAttributionValue(env.PHI_OTEL_USER);
	if (explicit) return explicit.toLowerCase();
	if (isExowattEmail(hubEmail)) return cleanAttributionValue(hubEmail)?.toLowerCase();
	const emails = git?.emails ?? [];
	// Highest-precedence scope first, so a repo-local exowatt email beats a global one.
	const exowatt = [...emails].reverse().find((entry) => isExowattEmail(entry.email));
	if (exowatt) return cleanAttributionValue(exowatt.email)?.toLowerCase();
	const effective = emails[emails.length - 1]?.email;
	if (effective) return cleanAttributionValue(effective)?.toLowerCase();
	return cleanAttributionValue(env.USER) ?? cleanAttributionValue(env.LOGNAME);
}

/**
 * The surface phi runs under. The old telemetry checked only for a TTY, so a P3 RPC session
 * reported `print`. Order: an explicit `PHI_CLIENT` (P3 sets `p3`; a parent passes its own to
 * subagents), Forca's env, then the app mode.
 */
export function resolveAttributionClient(env: Env, appMode: AttributionAppMode | undefined): AttributionClient {
	const explicit = env[CLIENT_ENV]?.trim().toLowerCase();
	if (explicit && explicit.length <= 32 && /^[a-z0-9][a-z0-9-]*$/u.test(explicit)) return explicit;
	if (env.FORCA_WORKTREE || env.FORCA_RUNNER || env.ORCA_WORKTREE || env.TERM_PROGRAM === "Orca") return "forca";
	switch (appMode) {
		case "interactive":
			return "tui";
		case "rpc":
			return "rpc";
		default:
			return "print";
	}
}

/** Pure resolution from already-gathered inputs; `resolveStaticAttribution` gathers them. */
export function buildStaticAttribution(inputs: AttributionInputs): StaticAttribution {
	const { env, git } = inputs;
	const subagentId = cleanAttributionValue(env.PI_SUBAGENT_ID);
	const mainCheckout = git?.commonGitDir ? dirname(git.commonGitDir) : undefined;
	const repo =
		repoFromRemoteUrl(git?.originUrl) ??
		cleanAttributionValue(basename(mainCheckout ?? inputs.cwd).replace(/[^A-Za-z0-9._-]/gu, ""));
	const branch = git?.branch && git.branch !== "HEAD" ? cleanAttributionValue(git.branch) : undefined;
	return {
		repo,
		branch,
		project: cleanAttributionValue(env.P3_PROJECT_ID),
		p3Thread: cleanAttributionValue(env.P3_THREAD_ID),
		agent: subagentId ? "subagent" : "main",
		subagentName: subagentId ? cleanAttributionValue(env.PI_SUBAGENT_NAME) : undefined,
		client: resolveAttributionClient(env, inputs.appMode),
		host: cleanAttributionValue(inputs.host),
		user: resolveAttributionUser(inputs),
		inheritedRootSession: subagentId ? cleanAttributionValue(env[ROOT_SESSION_ENV]) : undefined,
		phiVersion: VERSION,
	};
}

/** Parse `git config --show-scope --get-regexp` output. */
export function parseGitConfigScopes(output: string): { originUrl?: string; emails: GitFacts["emails"] } {
	let originUrl: string | undefined;
	const emails: GitFacts["emails"] = [];
	for (const line of output.split("\n")) {
		const match = /^(\S+)\t(\S+) (.*)$/u.exec(line.trim());
		if (!match) continue;
		const [, scope, key, value] = match;
		if (key === "remote.origin.url") originUrl = value;
		else if (key === "user.email" && value) emails.push({ scope, email: value });
	}
	return { originUrl, emails };
}

const GIT_TIMEOUT_MS = 1500;

function runGit(cwd: string, args: string[]): string | undefined {
	try {
		return execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			timeout: GIT_TIMEOUT_MS,
			stdio: ["ignore", "pipe", "ignore"],
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
		});
	} catch {
		return undefined;
	}
}

/** Three git calls, once per working directory; any failure leaves the field unset. */
export function readGitFacts(cwd: string): GitFacts {
	const config = parseGitConfigScopes(
		runGit(cwd, ["config", "--show-scope", "--get-regexp", "^(remote\\.origin\\.url|user\\.email)$"]) ?? "",
	);
	// symbolic-ref also names an unborn branch; a detached HEAD has none.
	const branch = runGit(cwd, ["symbolic-ref", "--short", "-q", "HEAD"])?.trim();
	const commonGitDir = runGit(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"])?.trim();
	return {
		originUrl: config.originUrl,
		emails: config.emails,
		branch: branch || undefined,
		commonGitDir: commonGitDir || undefined,
	};
}

function readHubEmail(): string | undefined {
	try {
		const parsed: unknown = JSON.parse(readFileSync(join(getAgentDir(), "hub.json"), "utf8"));
		const email = parsed && typeof parsed === "object" ? (parsed as { email?: unknown }).email : undefined;
		return typeof email === "string" ? email : undefined;
	} catch {
		return undefined;
	}
}

let appMode: AttributionAppMode | undefined;
/** Static attribution per working directory: an SDK host or a cross-project resume can serve another checkout. */
const cachedStatic = new Map<string, StaticAttribution>();
const MAX_CACHED_CWDS = 32;

export interface AttributionSessionInfo {
	sessionId?: string;
	cwd?: string;
}
let currentSession: (() => AttributionSessionInfo | undefined) | undefined;

/** Set by `main.ts` from the resolved app mode. */
export function setAttributionAppMode(mode: AttributionAppMode): void {
	appMode = mode;
	cachedStatic.clear();
}

/**
 * The session the process is serving (id and cwd), read lazily so `/new`, `/resume` and a
 * cross-project resume are followed. A per-request session (sdk.ts) wins where a caller has one.
 */
export function setAttributionSessionSource(source: () => AttributionSessionInfo | undefined): void {
	currentSession = source;
}

function readCurrentSession(): AttributionSessionInfo {
	try {
		return currentSession?.() ?? {};
	} catch {
		return {};
	}
}

/**
 * Static fields for a working directory (default: the current session's cwd, else the process
 * cwd), resolved once per directory.
 */
export function getStaticAttribution(cwd?: string): StaticAttribution {
	let dir = cwd ?? readCurrentSession().cwd;
	try {
		dir ??= process.cwd();
	} catch {
		dir = "";
	}
	const cached = cachedStatic.get(dir);
	if (cached) return cached;
	let resolved: StaticAttribution;
	try {
		resolved = buildStaticAttribution({
			env: process.env,
			cwd: dir,
			appMode,
			git: dir ? readGitFacts(dir) : undefined,
			hubEmail: readHubEmail(),
			host: hostname(),
		});
	} catch {
		resolved = { agent: process.env.PI_SUBAGENT_ID ? "subagent" : "main", client: "print", phiVersion: VERSION };
	}
	if (cachedStatic.size >= MAX_CACHED_CWDS) cachedStatic.clear();
	cachedStatic.set(dir, resolved);
	return resolved;
}

export function getAttributionContext(sessionId?: string, cwd?: string): AttributionContext {
	const current = readCurrentSession();
	const base = getStaticAttribution(cwd ?? current.cwd);
	const session = cleanAttributionValue(sessionId) ?? cleanAttributionValue(current.sessionId);
	return { ...base, session, rootSession: base.inheritedRootSession ?? session };
}

/** Test hook: forget cached state. */
export function resetAttributionForTests(): void {
	appMode = undefined;
	cachedStatic.clear();
	currentSession = undefined;
}

/** Env a parent passes to a subagent child so it rolls up to the same root and surface. */
export function attributionChildEnv(parentSessionId: string | undefined): Record<string, string> {
	const context = getAttributionContext(parentSessionId);
	const env: Record<string, string> = { [CLIENT_ENV]: context.client };
	if (context.rootSession) env[ROOT_SESSION_ENV] = context.rootSession;
	return env;
}

export function isExowattGatewayUrl(baseUrl: string | undefined): boolean {
	if (!baseUrl) return false;
	try {
		return new URL(baseUrl).origin === EXOWATT_GATEWAY_ORIGIN;
	} catch {
		return false;
	}
}

/** JSON with every non-ASCII code unit escaped, so it is a valid HTTP header value. */
function asciiJson(value: unknown): string {
	return JSON.stringify(value).replace(
		/[\u007f-\uffff]/gu,
		(c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}

/** A LiteLLM tag value: no commas (the header is comma-separated) and no spaces. */
function tagValue(value: string): string {
	return value.replace(/[,\s]/gu, "_");
}

export const GATEWAY_SESSION_HEADER = "x-litellm-session-id";
export const GATEWAY_TAGS_HEADER = "x-litellm-tags";
export const GATEWAY_SPEND_LOGS_METADATA_HEADER = "x-litellm-spend-logs-metadata";

/**
 * Request headers that label a gateway request (verified against LiteLLM 1.95.0's
 * `litellm/proxy/litellm_pre_call_utils.py`, no gateway config needed):
 *
 * - `x-litellm-session-id` -> `SpendLogs.session_id` (was a fresh uuid per request);
 * - `x-litellm-tags` -> `SpendLogs.request_tags` and the daily tag-spend table. Low-cardinality
 *   fields only (`repo:`, `client:`, `agent:`, `project:`), because each tag value becomes a
 *   daily aggregate row;
 * - `x-litellm-spend-logs-metadata` -> `metadata.spend_logs_metadata`, the full context.
 */
export function buildGatewayAttributionHeaders(context: AttributionContext): Record<string, string> {
	const headers: Record<string, string> = {};
	if (context.session) headers[GATEWAY_SESSION_HEADER] = context.session;
	const tags: string[] = [];
	if (context.repo) tags.push(`repo:${tagValue(context.repo)}`);
	tags.push(`client:${tagValue(context.client)}`);
	tags.push(`agent:${context.agent}`);
	if (context.project) tags.push(`project:${tagValue(context.project)}`);
	headers[GATEWAY_TAGS_HEADER] = tags.join(",");
	const metadata: Record<string, string | number> = { phi_attribution: ATTRIBUTION_SCHEMA_VERSION };
	const fields: Array<[string, string | undefined]> = [
		["repo", context.repo],
		["branch", context.branch],
		["project", context.project],
		["p3_thread", context.p3Thread],
		["session", context.session],
		["root_session", context.rootSession],
		["agent", context.agent],
		["subagent_name", context.subagentName],
		["client", context.client],
		["host", context.host],
		["user", context.user],
		["phi_version", context.phiVersion],
	];
	for (const [key, value] of fields) if (value) metadata[key] = value;
	headers[GATEWAY_SPEND_LOGS_METADATA_HEADER] = asciiJson(metadata);
	return headers;
}

/**
 * Add attribution headers to a request bound for the Exowatt gateway; any other base URL
 * (direct Anthropic, OpenAI, local models) is returned untouched. Caller-set values win.
 * Never throws: attribution must not break or slow a request.
 */
export function withGatewayAttribution(
	headers: Record<string, string | null> | undefined,
	baseUrl: string | undefined,
	sessionId: string | undefined,
	env: Env = process.env,
	cwd?: string,
): Record<string, string | null> | undefined {
	try {
		if (env[GATEWAY_ATTRIBUTION_ENV] === "0" || !isExowattGatewayUrl(baseUrl)) return headers;
		const added = buildGatewayAttributionHeaders(getAttributionContext(sessionId, cwd));
		const existing = new Set(Object.keys(headers ?? {}).map((key) => key.toLowerCase()));
		const merged: Record<string, string | null> = { ...(headers ?? {}) };
		for (const [key, value] of Object.entries(added)) if (!existing.has(key)) merged[key] = value;
		return merged;
	} catch {
		return headers;
	}
}
