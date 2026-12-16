/**
 * Sessions the phone starts in a FORCA tab. When the hub's machine runs FORCA (Exowatt's desktop
 * terminal app; CLI `forca`), an app `session.spawn` / `session.resume` starts an INTERACTIVE phi in a
 * new background FORCA tab instead of a headless child, so the person sees it on the computer at
 * once. The tab runs a launcher script (0700, in a 0700 directory under the hub's own directory) that
 * `cd`s to the folder, clears the session metadata the tab's shell may carry, exports what the
 * session needs to register with this hub (its spawn id, the hub directory and the agent/session
 * directory overrides of the hub's own process) and `exec`s the hub's phi invocation. No user text is
 * ever interpolated into shell code and the app's prompt never reaches argv: the hub sends it after
 * the session registers, exactly as for a headless child.
 *
 * Every `forca` call runs through an argument-array runner with a timeout; nothing here focuses a tab
 * (no `--focus`). The hub keeps the tabs it started (`forca-sessions.json`, by spawn id) so `session.close`
 * can end them after a hub restart too.
 */

import { execFile } from "node:child_process";
import { accessSync, chmodSync, constants, mkdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { ENV_AGENT_DIR, ENV_SESSION_DIR } from "../../config.ts";
import { readJsonFile, writeJsonFile } from "./files.ts";
import { INHERITED_SESSION_ENV, INHERITED_SESSION_ENV_PREFIXES, type PhiInvocation, SPAWN_ID_ENV } from "./spawn.ts";

// ---------------------------------------------------------------------------------------------
// Running the forca CLI
// ---------------------------------------------------------------------------------------------

export interface ForcaRunResult {
	code: number | null;
	stdout: string;
	stderr: string;
	/** Spawn error or timeout. */
	error?: string;
}

/** Runs one program with an argument array (no shell) and a timeout; never rejects. */
export type ForcaRunner = (command: string, args: string[], options: { timeoutMs: number }) => Promise<ForcaRunResult>;

export const execForca: ForcaRunner = (command, args, options) =>
	new Promise<ForcaRunResult>((done) => {
		try {
			execFile(
				command,
				args,
				{ timeout: options.timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: "utf8", windowsHide: true },
				(error, stdout, stderr) => {
					if (!error) return done({ code: 0, stdout, stderr });
					const failure = error as NodeJS.ErrnoException & { killed?: boolean; code?: number | string };
					done({
						code: typeof failure.code === "number" ? failure.code : null,
						stdout: stdout ?? "",
						stderr: stderr ?? "",
						...(failure.killed
							? { error: `timed out after ${options.timeoutMs} ms` }
							: typeof failure.code === "string"
								? { error: failure.code }
								: {}),
					});
				},
			);
		} catch (error) {
			done({ code: null, stdout: "", stderr: "", error: error instanceof Error ? error.message : String(error) });
		}
	});

/** FORCA.app's bundled CLI: the hub runs under launchd / systemd with a minimal PATH. */
export const FORCA_APP_CLI = "/Applications/FORCA.app/Contents/Resources/bin/forca";

/** Where the forca CLI is looked for after PATH. */
export function forcaCliFallbacks(home = homedir()): string[] {
	return [FORCA_APP_CLI, join(home, "Applications", "FORCA.app", "Contents", "Resources", "bin", "forca")];
}

function isExecutableFile(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/** `forca` on PATH, else FORCA.app's bundled CLI; undefined when neither exists. */
export function findForcaCli(path = process.env.PATH ?? "", fallbacks = forcaCliFallbacks()): string | undefined {
	for (const dir of path.split(delimiter)) {
		if (dir && isExecutableFile(join(dir, "forca"))) return join(dir, "forca");
	}
	return fallbacks.find(isExecutableFile);
}

/** The JSON object in a CLI's stdout (tolerates noise before and after it). */
function parseJson(stdout: string): unknown {
	const trimmed = stdout.trim();
	if (!trimmed) return undefined;
	try {
		return JSON.parse(trimmed);
	} catch {
		const start = trimmed.indexOf("{");
		const end = trimmed.lastIndexOf("}");
		if (start === -1 || end <= start) return undefined;
		try {
			return JSON.parse(trimmed.slice(start, end + 1));
		} catch {
			return undefined;
		}
	}
}

/** Short reason from a failed run (JSON error message, stderr, or the spawn error). */
export function forcaFailure(result: ForcaRunResult): string {
	const json = parseJson(result.stdout) as { error?: { message?: unknown } } | undefined;
	const message = typeof json?.error?.message === "string" ? json.error.message : undefined;
	const text = message ?? (result.stderr.trim() || result.stdout.trim() || result.error || `exit ${result.code}`);
	return text.replace(/\s+/g, " ").slice(0, 300);
}

/** `forca status --json` says the runtime is ready. */
export function parseForcaReady(stdout: string): boolean {
	const json = parseJson(stdout) as
		| { ok?: unknown; result?: { runtime?: { state?: unknown; reachable?: unknown } } }
		| undefined;
	if (!json || json.ok === false) return false;
	const runtime = json.result?.runtime;
	return runtime?.state === "ready" && runtime.reachable !== false;
}

/** Terminal handle from `forca terminal create --json` output; undefined when it failed. */
export function parseForcaHandle(stdout: string): string | undefined {
	const json = parseJson(stdout) as { ok?: unknown; result?: { terminal?: { handle?: unknown } } } | undefined;
	if (!json || json.ok === false) return undefined;
	const handle = json.result?.terminal?.handle;
	return typeof handle === "string" && handle.trim() ? handle.trim() : undefined;
}

/** POSIX single-quote a word (sh, bash, zsh). */
export function shQuote(value: string): string {
	if (value.includes("\0")) throw new Error("Shell words cannot contain NUL bytes.");
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface ForcaOptions {
	/** Runs the CLI (tests pass a fake). Default: `execFile`. */
	run?: ForcaRunner;
	/** Finds the CLI (tests). Default: `findForcaCli()`. */
	cli?: () => string | undefined;
	/** `forca status` bound (default 3 s): a FORCA that does not answer is treated as absent. */
	statusTimeoutMs?: number;
	/** `forca terminal create` / `close` bound (default 20 s). */
	terminalTimeoutMs?: number;
}

/** The forca CLI as the hub uses it: readiness, a background tab per session, closing it. */
export class Forca {
	private readonly run: ForcaRunner;
	private readonly cli: () => string | undefined;
	private readonly statusTimeoutMs: number;
	private readonly terminalTimeoutMs: number;

	constructor(options: ForcaOptions = {}) {
		this.run = options.run ?? execForca;
		this.cli = options.cli ?? (() => findForcaCli());
		this.statusTimeoutMs = options.statusTimeoutMs ?? 3000;
		this.terminalTimeoutMs = options.terminalTimeoutMs ?? 20_000;
	}

	/** The CLI path when the FORCA runtime on this machine is ready, else why not. */
	async ready(): Promise<{ cli: string } | { reason: string }> {
		const cli = this.cli();
		if (!cli) return { reason: "the forca CLI is not installed" };
		const result = await this.run(cli, ["status", "--json"], { timeoutMs: this.statusTimeoutMs });
		if (result.code === 0 && parseForcaReady(result.stdout)) return { cli };
		return { reason: result.code === 0 ? "the FORCA runtime is not ready" : `forca status: ${forcaFailure(result)}` };
	}

	/**
	 * Open a background tab running `sh <launcher>`: the folder as its worktree when FORCA knows it,
	 * else the active worktree (the launcher `cd`s to the folder either way). Never focuses the tab.
	 * Throws with every attempt's reason when no tab was created.
	 */
	async createTerminal(
		cli: string,
		options: { cwd: string; title: string; launcher: string },
	): Promise<{ handle: string; worktree: string }> {
		const command = `sh ${shQuote(options.launcher)}`;
		const failures: string[] = [];
		for (const worktree of [`path:${options.cwd}`, "active"]) {
			const result = await this.run(
				cli,
				["terminal", "create", "--worktree", worktree, "--title", options.title, "--command", command, "--json"],
				{ timeoutMs: this.terminalTimeoutMs },
			);
			const handle = result.code === 0 ? parseForcaHandle(result.stdout) : undefined;
			if (handle) return { handle, worktree };
			failures.push(`--worktree ${worktree}: ${forcaFailure(result)}`);
		}
		throw new Error(`forca terminal create failed (${failures.join("; ")})`);
	}

	/** Close a tab the hub started (its whole tab). */
	async closeTerminal(handle: string): Promise<{ ok: true } | { ok: false; detail: string }> {
		const cli = this.cli();
		if (!cli) return { ok: false, detail: "the forca CLI is not installed" };
		const result = await this.run(cli, ["terminal", "close", "--terminal", handle, "--tab", "--json"], {
			timeoutMs: this.terminalTimeoutMs,
		});
		const json = parseJson(result.stdout) as { ok?: unknown } | undefined;
		if (result.code === 0 && json?.ok !== false) return { ok: true };
		return { ok: false, detail: forcaFailure(result) };
	}
}

// ---------------------------------------------------------------------------------------------
// Launcher
// ---------------------------------------------------------------------------------------------

/**
 * Location overrides of the hub's own process that a session in a FORCA tab must share: the hub
 * directory (else it registers with another hub, or none, and the spawn times out), the agent
 * directory and the session directory. A FORCA tab does not inherit the hub's environment, so the
 * launcher clears these and exports the hub's values when set.
 */
export const FORCA_CARRIED_ENV_KEYS: readonly string[] = [
	"PI_REMOTE_DIR",
	...new Set([ENV_AGENT_DIR, "PI_CODING_AGENT_DIR", ENV_SESSION_DIR, "PI_CODING_AGENT_SESSION_DIR"]),
];

/** Set in every launcher: the person reads phi's own terminal UI in the tab. */
export const FORCA_TUI_ENV = { PI_TUI_MODE: "1" } as const;

/** The `FORCA_CARRIED_ENV_KEYS` set (non-blank) in `env`; relative paths resolved against this process's cwd. */
export function carriedHubEnv(env: NodeJS.ProcessEnv): Record<string, string> {
	const out: Record<string, string> = {};
	for (const key of FORCA_CARRIED_ENV_KEYS) {
		const value = env[key]?.trim();
		if (!value) continue;
		out[key] = value === "~" || value.startsWith("~/") ? value : resolve(value);
	}
	return out;
}

export interface ForcaLauncherSpec {
	spawnId: string;
	/** Folder the session runs in (`cd` first). */
	cwd: string;
	/** The hub's phi invocation (`PhiInvocation`). */
	invocation: PhiInvocation;
	/** Session arguments after the invocation (`buildSessionArgs`: model, thinking, name, service tier, resume). */
	args: readonly string[];
	/** The hub's environment: its `FORCA_CARRIED_ENV_KEYS` are exported. */
	hostEnv: NodeJS.ProcessEnv;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The environment a launcher exports, in order (after clearing the inherited session variables). */
export function forcaLauncherEnv(spec: Pick<ForcaLauncherSpec, "spawnId" | "hostEnv">): Record<string, string> {
	return { ...carriedHubEnv(spec.hostEnv), [SPAWN_ID_ENV]: spec.spawnId, ...FORCA_TUI_ENV };
}

/** The launcher script text. Every dynamic word is single-quoted; it never prompts. */
export function buildForcaLauncher(spec: ForcaLauncherSpec): string {
	const unset = [...new Set([...INHERITED_SESSION_ENV, ...FORCA_CARRIED_ENV_KEYS])];
	const sedExpressions = INHERITED_SESSION_ENV_PREFIXES.flatMap((prefix) => [
		"-e",
		shQuote(`s/^\\(${prefix}[A-Za-z0-9_]*\\)=.*/\\1/p`),
	]).join(" ");
	const lines = [
		"#!/bin/sh",
		`# phi remote: a session started from the phone (spawn ${spec.spawnId}).`,
		"# Generated by the phi remote hub; removed once the session registers.",
		`cd ${shQuote(spec.cwd)} || exit 1`,
		`unset ${unset.join(" ")}`,
		`for __phi_var in $(env | sed -n ${sedExpressions}); do unset "$__phi_var"; done`,
		"unset __phi_var",
	];
	for (const [key, value] of Object.entries(forcaLauncherEnv(spec))) {
		if (!ENV_NAME.test(key)) throw new Error(`Invalid environment variable name: ${key}`);
		lines.push(`export ${key}=${shQuote(value)}`);
	}
	const argv = [spec.invocation.command, ...spec.invocation.args, ...spec.args];
	lines.push(`exec ${argv.map(shQuote).join(" ")}`);
	return `${lines.join("\n")}\n`;
}

/** Write `<dir>/<spawnId>.sh` (directory and file 0700); returns its path. */
export function writeForcaLauncher(dir: string, spawnId: string, script: string): string {
	if (!/^[A-Za-z0-9-]{1,80}$/.test(spawnId)) throw new Error(`invalid spawn id ${spawnId}`);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	const path = join(dir, `${spawnId}.sh`);
	writeFileSync(path, script, { mode: 0o700 });
	chmodSync(path, 0o700);
	return path;
}

export function removeForcaLauncher(path: string): void {
	try {
		unlinkSync(path);
	} catch {
		// already gone
	}
}

// ---------------------------------------------------------------------------------------------
// Tabs the hub started
// ---------------------------------------------------------------------------------------------

/** A FORCA tab the hub started, by the spawn id its session registers with (for its whole life). */
export interface ForcaSessionRecord {
	spawnId: string;
	/** `forca terminal` handle of the tab. */
	handle: string;
	cwd: string;
	startedAt: number;
	/** The session the process last registered as (it may switch with /new or /resume). */
	sessionId?: string;
	pid?: number;
}

/** Records kept at most (oldest dropped). */
const MAX_FORCA_RECORDS = 200;
/** A tab whose session never registered is forgotten after this long. */
const UNREGISTERED_TTL_MS = 60 * 60 * 1000;

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function isRecord(value: unknown): value is ForcaSessionRecord {
	if (!value || typeof value !== "object") return false;
	const r = value as Record<string, unknown>;
	return (
		typeof r.spawnId === "string" &&
		typeof r.handle === "string" &&
		typeof r.cwd === "string" &&
		typeof r.startedAt === "number" &&
		(r.sessionId === undefined || typeof r.sessionId === "string") &&
		(r.pid === undefined || (typeof r.pid === "number" && Number.isInteger(r.pid) && r.pid > 0))
	);
}

/**
 * The tabs the hub started, persisted (0600) so they survive a hub restart: their sessions re-register
 * with the same spawn id and stay closable. Records of processes that are gone are dropped on load.
 */
export interface ForcaSessionsOptions {
	now?: () => number;
	/** Whether a recorded pid still runs (tests). */
	alive?: (pid: number) => boolean;
	log?: (line: string) => void;
}

export class ForcaSessions {
	private readonly records = new Map<string, ForcaSessionRecord>();
	private readonly path: string;
	private readonly options: ForcaSessionsOptions;

	constructor(path: string, options: ForcaSessionsOptions = {}) {
		this.path = path;
		this.options = options;
	}

	load(): void {
		const file = readJsonFile<{ sessions?: unknown }>(this.path);
		const now = (this.options.now ?? Date.now)();
		const alive = this.options.alive ?? processAlive;
		this.records.clear();
		for (const value of Array.isArray(file?.sessions) ? file.sessions : []) {
			if (!isRecord(value)) continue;
			const keep = value.pid !== undefined ? alive(value.pid) : now - value.startedAt < UNREGISTERED_TTL_MS;
			if (keep) this.records.set(value.spawnId, { ...value });
		}
		if (file && this.records.size !== (Array.isArray(file.sessions) ? file.sessions.length : 0)) this.save();
	}

	get size(): number {
		return this.records.size;
	}

	get(spawnId: string): ForcaSessionRecord | undefined {
		return this.records.get(spawnId);
	}

	list(): ForcaSessionRecord[] {
		return [...this.records.values()];
	}

	add(record: ForcaSessionRecord): void {
		this.records.delete(record.spawnId);
		this.records.set(record.spawnId, { ...record });
		while (this.records.size > MAX_FORCA_RECORDS) {
			const oldest = this.records.keys().next().value;
			if (oldest === undefined) break;
			this.records.delete(oldest);
		}
		this.save();
	}

	/** The process with this spawn id registered (again) as `sessionId`. */
	registered(spawnId: string, sessionId: string, pid: number | undefined): void {
		const record = this.records.get(spawnId);
		if (!record) return;
		if (record.sessionId === sessionId && record.pid === pid) return;
		record.sessionId = sessionId;
		if (pid !== undefined && pid > 0) record.pid = pid;
		this.save();
	}

	delete(spawnId: string): ForcaSessionRecord | undefined {
		const record = this.records.get(spawnId);
		if (!record) return undefined;
		this.records.delete(spawnId);
		this.save();
		return record;
	}

	private save(): void {
		try {
			writeJsonFile(this.path, { version: 1, sessions: this.list() });
		} catch (error) {
			this.options.log?.(`could not save ${this.path}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
}
