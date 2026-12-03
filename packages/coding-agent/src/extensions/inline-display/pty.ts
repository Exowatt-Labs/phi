/**
 * Run a full-screen program in a pseudo-terminal and watch its screen, for live inline displays.
 *
 * phi has no pty binding, so the pty comes from the system `script` utility (BSD on macOS, util-linux or BusyBox on
 * Linux): it opens a pty, runs the program on it and copies the program's output to its stdout and its stdin to the
 * program. The program sees a real terminal of the size set with `stty`; a later resize runs `stty` on the pty device
 * (its name is written to a temp file at start), which makes the kernel send SIGWINCH.
 *
 * `script` gets its input through `cat`: Node's stdio pipes are sockets, and BSD `script` refuses a socket (or a FIFO)
 * as stdin ("tcgetattr/ioctl: Operation not supported on socket"), but takes the pipe a shell makes. When `script`
 * exits, the wrapper records its exit code in a file and ends its process group, `cat` included.
 *
 * Two uses:
 * - Proxy (`terminal: true`): phi hands the user's terminal to the program as before, but through the pty, so the same
 *   screen can be streamed to a phone and phone keys can be typed into it. The real terminal answers the program's
 *   queries and owns the size.
 * - Headless (`terminal: false`): only phones see the screen; `VtScreen` answers the program's terminal queries.
 */

import { type ChildProcessByStdio, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { VtScreen } from "./vt.ts";

/** Minimum time between two `onFrame` calls. */
export const LIVE_FRAME_INTERVAL_MS = 100;
/** A synchronized update that never ends is shown anyway after this long. */
const MAX_SYNC_HOLD_MS = 250;
/** After Ctrl+C, time before the program is terminated, then killed. */
const STOP_TERM_MS = 1500;
const STOP_KILL_MS = 2000;

const SCRIPT_PATHS = ["/usr/bin/script", "/bin/script", "/usr/local/bin/script"];

/** The system `script` utility, or undefined when there is none. */
export function findScript(): string | undefined {
	return SCRIPT_PATHS.find((path) => existsSync(path));
}

/** Whether live displays can run here: macOS or Linux with a `script` utility. */
export function ptyAvailable(platform: NodeJS.Platform = process.platform): boolean {
	return (platform === "darwin" || platform === "linux") && findScript() !== undefined;
}

function shQuote(value: string): string {
	return /^[A-Za-z0-9_./:=@%+-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Inner shell: record the pty's name, size it, then become the program. */
const INNER = 'tty > "$1"; stty cols "$2" rows "$3" 2>/dev/null; shift 3; exec "$@"';

/** The `script` command line that runs `command args` on a pty of `cols` x `rows`, recording its name in `ttyFile`. */
export function scriptArgs(
	platform: NodeJS.Platform,
	ttyFile: string,
	cols: number,
	rows: number,
	command: string,
	args: readonly string[],
): string[] {
	const inner = ["/bin/sh", "-c", INNER, "sh", ttyFile, String(cols), String(rows), command, ...args];
	if (platform === "darwin") return ["-q", "/dev/null", ...inner];
	// util-linux and BusyBox: the command is one string for $SHELL -c; -f flushes, -e (util-linux) passes the exit code.
	return ["-q", "-f", "-e", "-c", inner.map(shQuote).join(" "), "/dev/null"];
}

export interface LiveAppOptions {
	command: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	cols: number;
	rows: number;
	/** Proxy the user's terminal (see the module comment). */
	terminal?: boolean;
	signal?: AbortSignal;
	/** The screen after a complete frame, at most every `frameIntervalMs`. */
	onFrame?: (screen: VtScreen) => void;
	frameIntervalMs?: number;
	/** Stop the program after this long. */
	maxMs?: number;
	platform?: NodeJS.Platform;
}

export class LiveApp {
	readonly screen: VtScreen;
	/** The program's exit code (130 when it was killed by a signal). */
	readonly exited: Promise<number>;
	private readonly child: ChildProcessByStdio<Writable, Readable, null>;
	private readonly statusFile: string;
	private readonly platform: NodeJS.Platform;
	private readonly tempDir: string;
	private readonly ttyFile: string;
	private readonly options: LiveAppOptions;
	private readonly decoder = new StringDecoder("utf8");
	private ttyName: string | undefined;
	private done = false;
	private dirty = false;
	private lastFrameAt = 0;
	private syncSince = 0;
	private frameTimer: ReturnType<typeof setTimeout> | undefined;
	private stopTimers: ReturnType<typeof setTimeout>[] = [];
	private maxTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly cleanups: Array<() => void> = [];

	constructor(options: LiveAppOptions) {
		const script = findScript();
		if (!script) throw new Error("no `script` utility for a pseudo-terminal");
		this.options = options;
		this.platform = options.platform ?? process.platform;
		this.tempDir = mkdtempSync(join(tmpdir(), "phi-inline-pty-"));
		this.ttyFile = join(this.tempDir, "tty");
		this.statusFile = join(this.tempDir, "status");
		const terminal = options.terminal === true;
		this.screen = new VtScreen(options.cols, options.rows, terminal ? {} : { onReply: (data) => this.write(data) });
		this.child = spawn(
			"/bin/sh",
			[
				"-c",
				's=$1; shift; cat | { "$@"; echo $? > "$s"; kill -TERM 0; }',
				"sh",
				this.statusFile,
				script,
				...scriptArgs(this.platform, this.ttyFile, options.cols, options.rows, options.command, options.args),
			],
			// Its own process group, so `kill 0` and stop() reach the wrapper, `cat` and `script` but not phi.
			{ cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "ignore"], detached: true },
		);
		this.child.stdin.on("error", () => {});
		this.child.stdout.on("data", (chunk: Buffer) => this.onOutput(chunk));
		if (terminal) this.proxyTerminal();
		const onAbort = () => this.stop();
		options.signal?.addEventListener("abort", onAbort, { once: true });
		this.cleanups.push(() => options.signal?.removeEventListener("abort", onAbort));
		if (options.maxMs !== undefined) {
			this.maxTimer = setTimeout(() => this.stop(), options.maxMs);
			this.maxTimer.unref?.();
		}
		this.exited = new Promise<number>((resolve) => {
			let settled = false;
			const finish = (code: number) => {
				if (settled) return;
				settled = true;
				this.finish();
				resolve(code);
			};
			this.child.once("error", () => finish(127));
			this.child.once("close", (code, signal) => finish(this.exitStatus() ?? code ?? (signal ? 130 : 1)));
		});
		if (options.signal?.aborted) this.stop();
	}

	/** Keys for the program, as a terminal would send them. */
	write(data: string): void {
		if (this.done || !data) return;
		this.child.stdin.write(data);
	}

	/** Resize the pty (the program redraws on SIGWINCH) and the screen. */
	resize(cols: number, rows: number): void {
		if (this.done) return;
		const c = Math.max(1, Math.floor(cols));
		const r = Math.max(1, Math.floor(rows));
		if (c === this.screen.cols && r === this.screen.rows) return;
		const device = this.device();
		if (!device) return;
		this.screen.resize(c, r);
		this.dirty = true;
		const flag = this.platform === "darwin" ? "-f" : "-F";
		const stty = spawn("stty", [flag, device, "cols", String(c), "rows", String(r)], { stdio: "ignore" });
		stty.on("error", () => {});
	}

	/** Ask the program to quit (Ctrl+C), then terminate and kill it if it does not. */
	stop(): void {
		if (this.done || this.stopTimers.length > 0) return;
		this.write("\x03");
		this.stopTimers.push(
			setTimeout(() => this.killGroup("SIGTERM"), STOP_TERM_MS),
			setTimeout(() => this.killGroup("SIGKILL"), STOP_TERM_MS + STOP_KILL_MS),
		);
	}

	private killGroup(signal: NodeJS.Signals): void {
		if (this.done || this.child.pid === undefined) return;
		try {
			process.kill(-this.child.pid, signal);
		} catch {
			this.child.kill(signal);
		}
	}

	/** `script`'s exit code from the wrapper's status file; undefined when it did not exit by itself. */
	private exitStatus(): number | undefined {
		try {
			const code = Number.parseInt(readFileSync(this.statusFile, "utf8").trim(), 10);
			return Number.isFinite(code) ? code : undefined;
		} catch {
			return undefined;
		}
	}

	private device(): string | undefined {
		if (this.ttyName) return this.ttyName;
		try {
			const name = readFileSync(this.ttyFile, "utf8").trim();
			if (name.startsWith("/dev/")) this.ttyName = name;
		} catch {
			// Not written yet.
		}
		return this.ttyName;
	}

	private onOutput(chunk: Buffer): void {
		if (this.options.terminal) process.stdout.write(chunk);
		this.screen.write(this.decoder.write(chunk));
		this.dirty = true;
		if (this.screen.syncing) {
			if (!this.syncSince) this.syncSince = Date.now();
			if (Date.now() - this.syncSince < MAX_SYNC_HOLD_MS) {
				this.scheduleFrame(MAX_SYNC_HOLD_MS);
				return;
			}
		} else {
			this.syncSince = 0;
		}
		this.scheduleFrame(0);
	}

	private scheduleFrame(minDelay: number): void {
		if (!this.options.onFrame || this.done) return;
		const interval = this.options.frameIntervalMs ?? LIVE_FRAME_INTERVAL_MS;
		const delay = Math.max(minDelay, this.lastFrameAt + interval - Date.now(), 0);
		if (this.frameTimer) {
			if (minDelay > 0) return;
			clearTimeout(this.frameTimer);
		}
		this.frameTimer = setTimeout(() => {
			this.frameTimer = undefined;
			this.emitFrame();
		}, delay);
	}

	private emitFrame(): void {
		if (!this.dirty || !this.options.onFrame) return;
		if (this.screen.syncing && this.syncSince && Date.now() - this.syncSince < MAX_SYNC_HOLD_MS) {
			this.scheduleFrame(MAX_SYNC_HOLD_MS - (Date.now() - this.syncSince));
			return;
		}
		this.dirty = false;
		this.lastFrameAt = Date.now();
		this.options.onFrame(this.screen);
	}

	private proxyTerminal(): void {
		const stdin = process.stdin;
		const wasRaw = stdin.isTTY ? stdin.isRaw : false;
		if (stdin.isTTY) stdin.setRawMode(true);
		const onData = (chunk: Buffer) => {
			if (!this.done) this.child.stdin.write(chunk);
		};
		stdin.on("data", onData);
		stdin.resume();
		const onResize = () => {
			const cols = process.stdout.columns;
			const rows = process.stdout.rows;
			if (cols && rows) this.resize(cols, rows);
		};
		process.stdout.on("resize", onResize);
		this.cleanups.push(() => {
			stdin.removeListener("data", onData);
			process.stdout.removeListener("resize", onResize);
			if (stdin.isTTY) stdin.setRawMode(wasRaw);
			stdin.pause();
		});
	}

	private finish(): void {
		if (this.done) return;
		// The last frame, before anything is torn down.
		if (this.frameTimer) clearTimeout(this.frameTimer);
		this.frameTimer = undefined;
		this.syncSince = 0;
		this.emitFrame();
		this.done = true;
		for (const timer of this.stopTimers) clearTimeout(timer);
		if (this.maxTimer) clearTimeout(this.maxTimer);
		for (const cleanup of this.cleanups.splice(0)) cleanup();
		this.child.stdin.destroy();
		rmSync(this.tempDir, { recursive: true, force: true });
	}
}
