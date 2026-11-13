/**
 * Running programs for inline display: resolving expo/exact's `exact-terminal` host, capturing a one-shot render (or
 * a shell command's colored output), and handing the terminal to an interactive app.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir, constants as osConstants } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { waitForChildProcess } from "../../utils/child-process.ts";
import { killProcessTree, trackDetachedChildPid, untrackDetachedChildPid } from "../../utils/shell.ts";

export const EXACT_TERMINAL_ENV = "PHI_EXACT_TERMINAL";
export const EXACT_TERMINAL_NAME = "exact-terminal";
/** Raw output kept from a child; the frame itself is capped far below this. */
export const MAX_CAPTURE_BYTES = 1024 * 1024;

export const MISSING_BINARY_HINT =
	"Install it with the inline-display skill's scripts/install-exact-terminal.sh (hub bundle farce/inline-display), " +
	`or set ${EXACT_TERMINAL_ENV} to its path. The \`ansi\` and \`command\` modes work without it.`;

function isExecutableFile(path: string): boolean {
	try {
		if (!statSync(path).isFile()) return false;
		if (process.platform !== "win32") accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function expandHome(path: string): string {
	if (path === "~") return homedir();
	if (path.startsWith("~/")) return join(homedir(), path.slice(2));
	return path;
}

/** Where `exact-terminal` is installed by the inline-display skill: `<agentDir>/inline-display/bin/exact-terminal`. */
export function agentDirExactTerminal(agentDir: string): string {
	return join(agentDir, "inline-display", "bin", EXACT_TERMINAL_NAME);
}

/**
 * Resolve the `exact-terminal` binary: `$PHI_EXACT_TERMINAL`, then `<agentDir>/inline-display/bin/exact-terminal`,
 * then `exact-terminal` on `PATH`. An override that is not an executable file is an error, not a fallthrough: the
 * user asked for that binary. Throws with install instructions when nothing is found.
 */
export function resolveExactTerminal(env: NodeJS.ProcessEnv, agentDir: string): string {
	const override = env[EXACT_TERMINAL_ENV]?.trim();
	if (override) {
		const path = resolve(expandHome(override));
		if (isExecutableFile(path)) return path;
		throw new Error(`${EXACT_TERMINAL_ENV}=${override} is not an executable file. ${MISSING_BINARY_HINT}`);
	}
	const installed = agentDirExactTerminal(agentDir);
	if (isExecutableFile(installed)) return installed;
	const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
	const names =
		process.platform === "win32" ? [`${EXACT_TERMINAL_NAME}.exe`, EXACT_TERMINAL_NAME] : [EXACT_TERMINAL_NAME];
	for (const dir of (env[pathKey] ?? "").split(delimiter)) {
		if (!dir || !isAbsolute(dir)) continue;
		for (const name of names) {
			const candidate = join(dir, name);
			if (isExecutableFile(candidate)) return candidate;
		}
	}
	throw new Error(
		`${EXACT_TERMINAL_NAME} not found (looked in $${EXACT_TERMINAL_ENV}, ${installed}, PATH). ${MISSING_BINARY_HINT}`,
	);
}

export interface CaptureResult {
	stdout: string;
	stderr: string;
	/** Exit code; a signal-killed child reports 128 + signal (or 1 when unknown). */
	exitCode: number;
	timedOut: boolean;
	/** True when output past MAX_CAPTURE_BYTES was dropped. */
	truncated: boolean;
}

export interface CaptureOptions {
	cwd: string;
	env: NodeJS.ProcessEnv;
	timeoutMs: number;
	signal?: AbortSignal;
	/** Text written to the child's stdin (the command for shells that read it there). */
	stdin?: string;
}

function collector() {
	const chunks: Buffer[] = [];
	let bytes = 0;
	let truncated = false;
	return {
		push(chunk: Buffer) {
			if (bytes >= MAX_CAPTURE_BYTES) {
				truncated = true;
				return;
			}
			const room = MAX_CAPTURE_BYTES - bytes;
			if (chunk.length > room) truncated = true;
			const kept = chunk.length > room ? chunk.subarray(0, room) : chunk;
			chunks.push(kept);
			bytes += kept.length;
		},
		text: () => Buffer.concat(chunks).toString("utf8"),
		get truncated() {
			return truncated;
		},
	};
}

/**
 * Run a program with piped output and capture stdout and stderr separately. The child runs in its own process group
 * (Unix) so a timeout or abort kills everything it started. Rejects with "aborted" when the signal fires.
 */
export async function captureProcess(command: string, args: string[], options: CaptureOptions): Promise<CaptureResult> {
	if (options.signal?.aborted) throw new Error("aborted");
	const child = spawn(command, args, {
		cwd: options.cwd,
		env: options.env,
		detached: process.platform !== "win32",
		stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
		windowsHide: true,
	});
	if (options.stdin !== undefined) {
		child.stdin?.on("error", () => {});
		child.stdin?.end(options.stdin);
	}
	if (child.pid) trackDetachedChildPid(child.pid);
	const out = collector();
	const err = collector();
	child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
	child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
	let timedOut = false;
	const kill = () => {
		if (child.pid) killProcessTree(child.pid);
	};
	const timer = setTimeout(() => {
		timedOut = true;
		kill();
	}, options.timeoutMs);
	options.signal?.addEventListener("abort", kill, { once: true });
	try {
		const code = await waitForChildProcess(child);
		if (options.signal?.aborted) throw new Error("aborted");
		return {
			stdout: out.text(),
			stderr: err.text(),
			exitCode: exitCodeOf(child, code),
			timedOut,
			truncated: out.truncated || err.truncated,
		};
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", kill);
		if (child.pid) untrackDetachedChildPid(child.pid);
	}
}

function exitCodeOf(child: ChildProcess, code: number | null): number {
	if (code !== null) return code;
	const signal = child.signalCode;
	return signal ? 128 + (osConstants.signals[signal] ?? 0) : 1;
}

/** Exit codes of an interactive app that mean "the user quit": 0, Ctrl+C (130) and SIGTERM (143). */
export function isNormalInteractiveExit(code: number): boolean {
	return code === 0 || code === 130 || code === 143;
}

/**
 * Run a program on the real terminal (stdio inherited) until it exits. It stays in phi's process group, so it is the
 * terminal's foreground job and may read the keyboard. The abort signal sends SIGTERM, then SIGKILL after 2 s.
 */
export async function runOnTerminal(
	command: string,
	args: string[],
	options: { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal },
): Promise<number> {
	if (options.signal?.aborted) throw new Error("aborted");
	const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: "inherit" });
	let forceKill: ReturnType<typeof setTimeout> | undefined;
	const onAbort = () => {
		child.kill("SIGTERM");
		forceKill = setTimeout(() => child.kill("SIGKILL"), 2000);
	};
	options.signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const code = await new Promise<number | null>((resolvePromise, reject) => {
			child.once("error", reject);
			child.once("exit", (exitCode) => resolvePromise(exitCode));
		});
		if (options.signal?.aborted) throw new Error("aborted");
		return exitCodeOf(child, code);
	} finally {
		if (forceKill) clearTimeout(forceKill);
		options.signal?.removeEventListener("abort", onAbort);
	}
}
