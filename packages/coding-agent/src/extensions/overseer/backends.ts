/**
 * Where threads run: a headless hub child (the default, `auto`), or, only when the caller asks for
 * it, a detached tmux session on the overseer's private tmux server (`tmux -L phi-overseer`).
 *
 * tmux threads start from a launcher script (0700) that `cd`s to the thread's cwd, clears the
 * session metadata inherited from the overseer, exports the thread environment and `exec`s the
 * same phi invocation with a pre-generated `--session-id`. The prompt sits in a 0600 file next to it
 * and is read with `"$(cat file)"`; no user text is ever interpolated into shell code. The prompt
 * therefore ends up in phi's argv (visible in `ps`): phi has no prompt-file input that yields the
 * same first user message (`@file` wraps the text in `<file name=…>` tags, and piped stdin switches
 * phi to print mode). Every external program runs through an argument-array `Runner` with a timeout.
 */

import { execFile } from "node:child_process";
import { accessSync, chmodSync, constants, mkdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { ENV_AGENT_DIR, ENV_SESSION_DIR } from "../../config.ts";
import type { PhiInvocation } from "../../remote/hub/spawn.ts";
import type { RemoteServiceTier } from "../../remote/protocol.ts";
import { BACKEND_CHOICES, type LaunchBackend, type Runner, type RunResult } from "./types.ts";

/** Default runner: `execFile` (no shell), bounded output, never rejects. */
export const defaultRunner: Runner = (command, args, options = {}) =>
	new Promise<RunResult>((resolve) => {
		const timeout = options.timeoutMs ?? 15_000;
		try {
			execFile(
				command,
				args,
				{
					timeout,
					maxBuffer: 4 * 1024 * 1024,
					cwd: options.cwd,
					env: options.env,
					encoding: "utf8",
					windowsHide: true,
				},
				(error, stdout, stderr) => {
					if (!error) return resolve({ code: 0, stdout, stderr });
					const failure = error as NodeJS.ErrnoException & { killed?: boolean; code?: number | string };
					resolve({
						code: typeof failure.code === "number" ? failure.code : null,
						stdout: stdout ?? "",
						stderr: stderr ?? "",
						...(failure.killed
							? { error: `timed out after ${timeout} ms` }
							: typeof failure.code === "string"
								? { error: failure.code }
								: {}),
					});
				},
			);
		} catch (error) {
			resolve({ code: null, stdout: "", stderr: "", error: error instanceof Error ? error.message : String(error) });
		}
	});

/** Absolute path of `command` on PATH, or undefined. */
export function whichOnPath(command: string, path = process.env.PATH ?? ""): string | undefined {
	for (const dir of path.split(delimiter)) {
		if (!dir) continue;
		const candidate = join(dir, command);
		try {
			accessSync(candidate, constants.X_OK);
			if (statSync(candidate).isFile()) return candidate;
		} catch {
			// not here
		}
	}
	return undefined;
}

/** POSIX single-quote a word. Works in sh, bash, zsh and tmux shell-commands. */
export function shQuote(value: string): string {
	if (value.includes("\0")) throw new Error("Shell words cannot contain NUL bytes.");
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Variables an overseer's environment may carry that must not reach a thread. */
export const UNSET_VARS = [
	"PI_PROVIDER",
	"PI_MODEL",
	"PI_REASONING_LEVEL",
	"PI_TUI_MODE",
	"PHI_REMOTE",
	"PHI_REMOTE_SPAWN_ID",
	"PHI_REMOTE_SERVICE",
	// Re-exported from the thread env when the overseer is read-only (/no-optmem); never inherited.
	"PHI_NO_OPTMEM",
] as const;
/**
 * Set in every launcher (after the unsets): a launched (tmux) thread always runs phi's own terminal
 * UI that a human reads, whether or not the overseer itself is a terminal session. Headless threads
 * never get it (the hub's env allowlist drops it and they run in RPC mode).
 */
export const LAUNCHER_TUI_ENV = { PI_TUI_MODE: "1" } as const;
/** Prefixes cleared the same way (the thread's own PHI_OVERSEER_* / PHI_SUBAGENT_MODEL_* are re-exported). */
export const UNSET_PREFIXES = ["PI_SESSION_", "PI_SUBAGENT_", "PHI_OVERSEER_", "PHI_SUBAGENT_MODEL_"] as const;

/**
 * Location overrides of the overseer's own process that a thread must share: the hub directory
 * (else a launched thread registers with another hub and the spawn times out), the agent directory
 * (registry, agent mail, auth) and the session directory. A tmux server does not inherit the
 * overseer's environment, so the launcher exports them when set.
 */
export const CARRIED_ENV_KEYS = [
	"PI_REMOTE_DIR",
	...new Set([ENV_AGENT_DIR, "PI_CODING_AGENT_DIR", ENV_SESSION_DIR, "PI_CODING_AGENT_SESSION_DIR"]),
] as const;

/** The `CARRIED_ENV_KEYS` set (non-blank) in `env`; relative paths resolved against this process's cwd. */
export function carriedEnv(env: NodeJS.ProcessEnv): Record<string, string> {
	const out: Record<string, string> = {};
	for (const key of CARRIED_ENV_KEYS) {
		const value = env[key]?.trim();
		if (!value) continue;
		out[key] = value === "~" || value.startsWith("~/") ? value : resolve(value);
	}
	return out;
}

export interface LauncherSpec {
	sessionId: string;
	name: string;
	cwd: string;
	invocation: PhiInvocation;
	model?: string;
	thinking?: string;
	env: Record<string, string>;
	/** The overseer's environment: `CARRIED_ENV_KEYS` set there are exported too. */
	hostEnv?: NodeJS.ProcessEnv;
	promptFile: string;
	appendSystemPromptFile?: string;
	/** `fast` adds `--service-tier fast` (fast mode); `default` or absent adds nothing. */
	serviceTier?: RemoteServiceTier;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The launcher script text. Every dynamic word is single-quoted. */
export function buildLauncherScript(spec: LauncherSpec): string {
	const args = [
		spec.invocation.command,
		...spec.invocation.args,
		"--session-id",
		spec.sessionId,
		...(spec.model ? ["--model", spec.model] : []),
		...(spec.thinking ? ["--thinking", spec.thinking] : []),
		...(spec.serviceTier === "fast" ? ["--service-tier", "fast"] : []),
		"--name",
		spec.name,
		...(spec.appendSystemPromptFile ? ["--append-system-prompt", spec.appendSystemPromptFile] : []),
	];
	const sedExpressions = UNSET_PREFIXES.flatMap((prefix) => [
		"-e",
		shQuote(`s/^\\(${prefix}[A-Za-z0-9_]*\\)=.*/\\1/p`),
	]).join(" ");
	const lines = [
		"#!/bin/sh",
		`# phi overseer thread ${shQuote(spec.name.replace(/[\r\n]+/g, " "))} (session ${spec.sessionId}).`,
		"# Generated by the overseer; safe to delete once the thread has exited.",
		`cd ${shQuote(spec.cwd)} || exit 1`,
		`unset ${UNSET_VARS.join(" ")}`,
		`for __phi_var in $(env | sed -n ${sedExpressions}); do unset "$__phi_var"; done`,
		"unset __phi_var",
	];
	const exported = { ...(spec.hostEnv ? carriedEnv(spec.hostEnv) : {}), ...spec.env, ...LAUNCHER_TUI_ENV };
	for (const [key, value] of Object.entries(exported)) {
		if (!ENV_NAME.test(key)) throw new Error(`Invalid environment variable name: ${key}`);
		lines.push(`export ${key}=${shQuote(value)}`);
	}
	// `--` ends phi's options, so a prompt starting with "-" stays a message.
	lines.push(`exec ${args.map(shQuote).join(" ")} -- "$(cat ${shQuote(spec.promptFile)})"`);
	return `${lines.join("\n")}\n`;
}

export interface LaunchFiles {
	launcher: string;
	promptFile: string;
	appendSystemPromptFile?: string;
}

/** Launch file paths for a session id under `<agentDir>/overseer/launch/`. */
export function launchPaths(agentDir: string, sessionId: string): LaunchFiles & { dir: string; systemFile: string } {
	const dir = join(agentDir, "overseer", "launch");
	return {
		dir,
		launcher: join(dir, `${sessionId}.sh`),
		promptFile: join(dir, `${sessionId}.prompt`),
		systemFile: join(dir, `${sessionId}.system.md`),
	};
}

function writePrivate(path: string, content: string, mode: number): void {
	writeFileSync(path, content, { mode });
	chmodSync(path, mode);
}

/**
 * Write the prompt (0600), the optional system-prompt addition (0600) and the launcher (0700) into
 * a 0700 directory. A prompt starting with "@" gets a leading space: phi reads `@path` as a file.
 */
export function writeLaunchFiles(
	agentDir: string,
	spec: Omit<LauncherSpec, "promptFile" | "appendSystemPromptFile">,
	prompt: string,
	appendSystemPrompt?: string,
): LaunchFiles {
	const paths = launchPaths(agentDir, spec.sessionId);
	mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
	chmodSync(join(agentDir, "overseer"), 0o700);
	chmodSync(paths.dir, 0o700);
	writePrivate(paths.promptFile, prompt.startsWith("@") ? ` ${prompt}` : prompt, 0o600);
	let appendSystemPromptFile: string | undefined;
	if (appendSystemPrompt?.trim()) {
		writePrivate(paths.systemFile, appendSystemPrompt, 0o600);
		appendSystemPromptFile = paths.systemFile;
	}
	writePrivate(
		paths.launcher,
		buildLauncherScript({ ...spec, promptFile: paths.promptFile, appendSystemPromptFile }),
		0o700,
	);
	return { launcher: paths.launcher, promptFile: paths.promptFile, appendSystemPromptFile };
}

/** Remove a thread's launch files (best effort). */
export function removeLaunchFiles(agentDir: string, sessionId: string): void {
	const paths = launchPaths(agentDir, sessionId);
	for (const path of [paths.launcher, paths.promptFile, paths.systemFile]) {
		try {
			unlinkSync(path);
		} catch {
			// already gone
		}
	}
}

/** `phi-<name>` with only characters tmux accepts in a session name. */
export function tmuxSessionName(name: string): string {
	const clean = name
		.replace(/[^A-Za-z0-9_-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 40);
	return `phi-${clean || "thread"}`;
}

function parseJson(text: string): unknown {
	const trimmed = text.trim();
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
export function runFailure(result: RunResult): string {
	const json = parseJson(result.stdout) as { error?: { message?: unknown } } | undefined;
	const message = typeof json?.error?.message === "string" ? json.error.message : undefined;
	const text = message ?? (result.stderr.trim() || result.stdout.trim() || result.error || `exit ${result.code}`);
	return text.replace(/\s+/g, " ").slice(0, 300);
}

export interface BackendChoiceResult {
	backend: LaunchBackend;
}

/**
 * Resolve `backend`. `auto` (or none) is always headless: nothing on the machine (a terminal app, a
 * tmux on PATH, the client phi runs in) changes it. `tmux` must be asked for and must be on PATH.
 */
export function selectBackend(
	requested: string | undefined,
	deps: { which: (command: string) => string | undefined },
): BackendChoiceResult {
	const choice = requested ?? "auto";
	if (choice === "auto" || choice === "headless") return { backend: "headless" };
	if (choice === "tmux") {
		if (!deps.which("tmux")) throw new Error('backend "tmux": tmux is not on PATH.');
		return { backend: "tmux" };
	}
	throw new Error(`Unknown backend "${choice}". Use ${BACKEND_CHOICES.join(", ")} (auto = headless).`);
}

function withoutKeys(env: NodeJS.ProcessEnv, keys: readonly string[]): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = { ...env };
	for (const key of keys) delete out[key];
	return out;
}

/**
 * The private tmux server (`tmux -L phi-overseer`) every new tmux thread runs on. Threads never
 * land on the server of the terminal the overseer runs in (a devbox shell, a user's own tmux):
 * they would show up as that terminal's sessions (`tmux ls`, the session switcher, `db shell`).
 * Attach with `tmux -L phi-overseer attach -t =phi-<name>`.
 */
export const OVERSEER_TMUX_SOCKET = "phi-overseer";

/**
 * tmux's server-selection flags for a thread's socket: a `-L` name, an `-S` path (a socket a
 * re-adopted thread reported), or none for a legacy record (the server `TMUX`/default resolves to).
 */
export function tmuxSocketArgs(socket: string | undefined): string[] {
	if (!socket) return [];
	return socket.includes("/") ? ["-S", socket] : ["-L", socket];
}

/** `tmux`, `tmux -L <name>` or `tmux -S <path>` for messages a human copies (quoted when needed). */
export function tmuxCommand(socket: string | undefined): string {
	const words = ["tmux", ...tmuxSocketArgs(socket)];
	return words.map((word) => (/^[A-Za-z0-9_./=-]+$/.test(word) ? word : shQuote(word))).join(" ");
}

/**
 * Environment for a tmux client that targets an explicit socket: without `TMUX`/`TMUX_PANE` (no
 * nesting, no inherited server) and without this session's /no-optmem (a server this starts keeps
 * its environment for every later session; the launcher exports it for the thread when it applies).
 */
export function tmuxClientEnv(env: NodeJS.ProcessEnv, socket: string | undefined): NodeJS.ProcessEnv {
	return withoutKeys(env, socket ? ["PHI_NO_OPTMEM", "TMUX", "TMUX_PANE"] : ["PHI_NO_OPTMEM"]);
}

/**
 * Start a detached tmux session running the launcher on the overseer's private tmux server;
 * retries once with a unique suffix.
 */
export async function createTmuxSession(
	run: Runner,
	options: { name: string; sessionId: string; cwd: string; launcher: string; socket?: string },
): Promise<string> {
	const socket = options.socket ?? OVERSEER_TMUX_SOCKET;
	const base = tmuxSessionName(options.name);
	const command = `sh ${shQuote(options.launcher)}`;
	let last = "";
	for (const session of [base, `${base}-${options.sessionId.slice(-6)}`]) {
		const result = await run(
			"tmux",
			[...tmuxSocketArgs(socket), "new-session", "-d", "-s", session, "-c", options.cwd, command],
			{ timeoutMs: 10_000, env: tmuxClientEnv(process.env, socket) },
		);
		if (result.code === 0) return session;
		last = runFailure(result);
		if (!/duplicate session/i.test(last)) break;
	}
	throw new Error(`tmux new-session failed: ${last}`);
}

/**
 * tmux's answers when the session is not there: the launcher `exec`s phi, so a thread that exited
 * (or was closed over ctl) has already ended its tmux session, and the server with it when it was
 * the last one.
 */
const TMUX_GONE = /can't find session|session not found|no server running|error connecting to .*no such file/i;

/** Kill a thread's tmux session (exact name match); a session that is already gone counts as closed. */
export async function closeTmuxSession(
	run: Runner,
	session: string,
	socket?: string,
): Promise<{ ok: boolean; gone?: boolean; detail?: string }> {
	const result = await run("tmux", [...tmuxSocketArgs(socket), "kill-session", "-t", `=${session}`], {
		timeoutMs: 10_000,
		...(socket ? { env: tmuxClientEnv(process.env, socket) } : {}),
	});
	if (result.code === 0) return { ok: true };
	const detail = runFailure(result);
	return TMUX_GONE.test(detail) ? { ok: true, gone: true } : { ok: false, detail };
}
