/**
 * `session.transfer` pipeline (the hub-native port of the transfer-to-devbox extension):
 *
 *   prepare  `db --version` (0.6.8+), `db device --json`, the device alias, the local transcript;
 *   sync     `db sync --device <d> --wake --plain` (each line forwarded); a skipped device or an
 *            ssh connection failure counts as unreachable;
 *   verify   one ssh round trip: the transcript is byte-identical there (size + sha256), where the
 *            session's folder is, the machine's hostname and hub id. Behind -> one more sync;
 *            ahead / diverged -> fail, never overwrite.
 *
 * ssh connection failures are retried after 5 s and 10 s; an AWS devbox that stays unreachable
 * gets one `devbox doctor --fix` (devbox CLI 13+) and one more try; else a plain-language reason.
 * Nothing here touches the session: the hub closes it later (`session.transfer.finish`).
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, createReadStream, existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { TransferDevice, TransferPhase } from "../protocol.ts";
import {
	buildProbeScript,
	classifySshFailure,
	compareCopies,
	type DbDevice,
	type DoctorCheck,
	devboxBoxArgs,
	deviceLabel,
	doctorSupported,
	homeRelative,
	isAwsDevboxHost,
	MIN_DB_VERSION,
	parseDbVersion,
	parseDevices,
	parseDoctor,
	parseProbe,
	parseVerdict,
	plainSyncLine,
	type RemoteProbe,
	safeJson,
	sshFailureText,
	syncLinePercent,
	syncVerdict,
	unreachableMessage,
	versionAtLeast,
} from "./transfer-lib.ts";

// ---------------------------------------------------------------------------------------------
// Process runner
// ---------------------------------------------------------------------------------------------

export interface RunResult {
	code: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	aborted: boolean;
	/** Spawn failure (ENOENT, EACCES, ...). */
	error?: string;
}

export interface RunOptions {
	timeoutMs: number;
	signal?: AbortSignal;
	input?: string;
	onLine?: (line: string) => void;
	env?: NodeJS.ProcessEnv;
}

/**
 * Run a command without a shell, in its own process group so a timeout or a cancel stops the
 * whole tree: SIGINT first (db sync re-pauses every Mutagen session on SIGINT), then SIGTERM,
 * then SIGKILL.
 */
export function run(command: string, args: readonly string[], options: RunOptions): Promise<RunResult> {
	return new Promise((resolve) => {
		let stdout = "";
		let stderr = "";
		let pending = "";
		let timedOut = false;
		let aborted = false;
		let settled = false;
		const timers: NodeJS.Timeout[] = [];
		const child = spawn(command, [...args], {
			detached: true,
			stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
			env: { ...(options.env ?? process.env), NO_COLOR: "1", FORCE_COLOR: "0" },
		});
		const stop = (): void => {
			if (child.pid === undefined || child.exitCode !== null) return;
			const group = (sig: NodeJS.Signals): void => {
				try {
					process.kill(-(child.pid as number), sig);
				} catch {
					// already gone
				}
			};
			group("SIGINT");
			timers.push(setTimeout(() => group("SIGTERM"), 8_000));
			timers.push(setTimeout(() => group("SIGKILL"), 20_000));
		};
		const onAbort = (): void => {
			aborted = true;
			stop();
		};
		if (options.signal?.aborted === true) onAbort();
		options.signal?.addEventListener("abort", onAbort, { once: true });
		timers.push(
			setTimeout(() => {
				timedOut = true;
				stop();
			}, options.timeoutMs),
		);
		const emitLines = (chunk: string): void => {
			if (options.onLine === undefined) return;
			pending += chunk;
			const parts = pending.split(/\r?\n|\r/u);
			pending = parts.pop() ?? "";
			for (const part of parts) {
				const line = part.trim();
				if (line.length > 0) options.onLine(line);
			}
		};
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			stdout += chunk;
			emitLines(chunk);
		});
		child.stderr?.on("data", (chunk: string) => {
			stderr += chunk;
			emitLines(chunk);
		});
		if (options.input !== undefined && child.stdin !== null) {
			child.stdin.on("error", () => {});
			child.stdin.end(options.input);
		}
		const finish = (result: RunResult): void => {
			if (settled) return;
			settled = true;
			for (const timer of timers) clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			resolve(result);
		};
		child.on("error", (error) => finish({ code: null, stdout, stderr, timedOut, aborted, error: error.message }));
		child.on("close", (code) => finish({ code, stdout, stderr, timedOut, aborted }));
	});
}

/** Thrown when the transfer was cancelled (`session.transfer.cancel`). */
export class Cancelled extends Error {
	constructor() {
		super("cancelled");
	}
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(new Cancelled());
			return;
		}
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = (): void => {
			clearTimeout(timer);
			reject(new Cancelled());
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

/** First non-empty line of a failed run, for one-line error messages. */
export function failureText(result: RunResult): string {
	if (result.error !== undefined) return result.error;
	if (result.timedOut) return "timed out";
	if (result.aborted) return "cancelled";
	const text = `${result.stderr}\n${result.stdout}`
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	return text.at(-1) ?? `exit ${String(result.code)}`;
}

/** The PATH the hub searches and gives its children: launchd/systemd PATHs lack the user bins. */
export function defaultSearchPath(): string {
	return [
		...(process.env.PATH ?? "").split(delimiter),
		join(homedir(), ".local", "bin"),
		"/opt/homebrew/bin",
		"/usr/local/bin",
		"/usr/bin",
		"/bin",
	]
		.filter((dir, index, all) => dir.length > 0 && all.indexOf(dir) === index)
		.join(delimiter);
}

export function which(name: string, searchPath: string): string | undefined {
	for (const dir of searchPath.split(delimiter)) {
		if (!dir) continue;
		const candidate = join(dir, name);
		try {
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {
			// keep looking
		}
	}
	return undefined;
}

export function fileDigest(path: string): Promise<{ size: number; sha: string }> {
	return new Promise((resolve, reject) => {
		const hash = createHash("sha256");
		let size = 0;
		createReadStream(path)
			.on("data", (chunk: string | Buffer) => {
				const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
				size += buffer.length;
				hash.update(buffer);
			})
			.on("error", reject)
			.on("end", () => resolve({ size, sha: hash.digest("hex") }));
	});
}

// ---------------------------------------------------------------------------------------------
// Devices
// ---------------------------------------------------------------------------------------------

export interface TransferEnv {
	/** Where `db`, `ssh`, `devbox` are looked up; also the children's PATH. */
	searchPath?: string;
	home?: string;
	/** ssh connection-failure retry delays (default 5 s, 10 s). */
	retryDelaysMs?: readonly number[];
	doctorTimeoutMs?: number;
	syncTimeoutMs?: number;
	sshTimeoutMs?: number;
}

function resolved(env: TransferEnv): {
	searchPath: string;
	home: string;
	childEnv: NodeJS.ProcessEnv;
	retryDelaysMs: readonly number[];
	doctorTimeoutMs: number;
	syncTimeoutMs: number;
	sshTimeoutMs: number;
} {
	const searchPath = env.searchPath ?? defaultSearchPath();
	return {
		searchPath,
		home: env.home ?? homedir(),
		childEnv: { ...process.env, PATH: searchPath },
		retryDelaysMs: env.retryDelaysMs ?? [5_000, 10_000],
		doctorTimeoutMs: env.doctorTimeoutMs ?? 90_000,
		syncTimeoutMs: env.syncTimeoutMs ?? 20 * 60_000,
		sshTimeoutMs: env.sshTimeoutMs ?? 60_000,
	};
}

export type DevicesResult = { ok: true; devices: DbDevice[]; db: string } | { ok: false; message: string };

/** `db device --json`, or why it is unavailable (no `db`, too old). */
export async function loadDevices(env: TransferEnv = {}, signal?: AbortSignal): Promise<DevicesResult> {
	const { searchPath, childEnv } = resolved(env);
	const db = which("db", searchPath) ?? which("devbox-cli", searchPath);
	if (db === undefined) return { ok: false, message: "The Devbox CLI `db` is not installed on this computer." };
	const versionRun = await run(db, ["--version"], { timeoutMs: 15_000, signal, env: childEnv });
	const version = parseDbVersion(versionRun.stdout);
	if (version === undefined)
		return { ok: false, message: `Could not read \`db --version\`: ${failureText(versionRun)}` };
	if (!versionAtLeast(version, MIN_DB_VERSION)) {
		return {
			ok: false,
			message: `Devbox ${version.join(".")} is too old to transfer sessions (needs ${MIN_DB_VERSION.join(".")}+). Update db first.`,
		};
	}
	const deviceRun = await run(db, ["device", "--json"], { timeoutMs: 20_000, signal, env: childEnv });
	if (deviceRun.code !== 0) return { ok: false, message: `db device failed: ${failureText(deviceRun)}` };
	return { ok: true, devices: parseDevices(safeJson(deviceRun.stdout)).devices, db };
}

export function toTransferDevice(device: DbDevice): TransferDevice {
	return {
		alias: device.device,
		host: device.host,
		label: deviceLabel(device),
		...(device.isDefault ? { default: true as const } : {}),
	};
}

// ---------------------------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------------------------

export interface TransferSink {
	phase(phase: TransferPhase, status: "active" | "done", detail?: string, pct?: number): void;
	line(phase: TransferPhase, line: string, pct?: number): void;
}

export type TransferOutcome =
	| {
			ok: true;
			device: DbDevice;
			remotePath: string;
			remoteCwd: string;
			cwdFallback: boolean;
			probe: RemoteProbe;
			local: { size: number; sha: string };
	  }
	| { ok: false; code: string; message: string };

export interface TransferInput {
	sessionFile: string;
	cwd: string;
	device: string;
}

type Attempt =
	| { kind: "ok"; stdout: string }
	| { kind: "failed"; code: string; message: string }
	| { kind: "unreachable"; reason: string };

export async function runTransfer(
	input: TransferInput,
	sink: TransferSink,
	signal: AbortSignal,
	env: TransferEnv = {},
): Promise<TransferOutcome> {
	const cfg = resolved(env);
	const check = (): void => {
		if (signal.aborted) throw new Cancelled();
	};
	const fail = (code: string, message: string): TransferOutcome => ({ ok: false, code, message });

	// prepare
	sink.phase("prepare", "active", "Checking the transcript and the devbox CLI");
	if (!existsSync(input.sessionFile)) return fail("not_found", "This session has no transcript on disk yet.");
	const loaded = await loadDevices(env, signal);
	check();
	if (!loaded.ok) return fail("setup", loaded.message);
	const device = loaded.devices.find((d) => d.device === input.device);
	if (!device) {
		const known = loaded.devices.map((d) => d.device).join(", ");
		return fail("not_found", `Unknown device "${input.device}"${known ? ` (devices: ${known})` : ""}.`);
	}
	const db = loaded.db;
	sink.phase(
		"prepare",
		"done",
		`${deviceLabel(device)} (${device.username ? `${device.username}@` : ""}${device.host})`,
		5,
	);

	const sessionRel = homeRelative(input.sessionFile, cfg.home);
	const cwdRel = homeRelative(input.cwd, cfg.home);
	const script = buildProbeScript({
		sessionFile: input.sessionFile,
		...(sessionRel === undefined ? {} : { sessionRel }),
		cwd: input.cwd,
		...(cwdRel === undefined ? {} : { cwdRel }),
	});
	const what = isAwsDevboxHost(device.host) ? "the devbox" : device.device;
	let doctorRan = false;
	let doctor: DoctorCheck[] | undefined;
	let verdict: string | undefined;

	const syncAndProbe = async (label: string): Promise<Attempt> => {
		sink.phase("sync", "active", label, 10);
		const sync = await run(db, ["sync", "--device", device.device, "--wake", "--plain"], {
			timeoutMs: cfg.syncTimeoutMs,
			signal,
			env: cfg.childEnv,
			onLine: (line) => {
				const text = plainSyncLine(line);
				sink.line("sync", text, syncLinePercent(text));
			},
		});
		check();
		const outcome = syncVerdict(`${sync.stderr}\n${sync.stdout}`, device.device);
		if (sync.code !== 0) {
			const why =
				outcome.state === "failed" && outcome.detail !== ""
					? `${device.device} failed ${outcome.detail}`
					: failureText(sync);
			return { kind: "failed", code: "sync", message: `db sync failed: ${why}` };
		}
		if (outcome.state === "skipped") return { kind: "unreachable", reason: `db sync skipped it: ${outcome.detail}` };
		sink.phase("sync", "done", outcome.state === "synced" ? `Synced ${what}` : "Nothing to sync", 70);
		const target = device.username.length > 0 ? `${device.username}@${device.host}` : device.host;
		const sshArgs = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=20", "-p", String(device.port), target, "sh", "-s"];
		const ssh = which("ssh", cfg.searchPath) ?? "ssh";
		for (let retry = 0; ; retry++) {
			sink.phase("verify", "active", `Checking the transcript on ${what}`, 75);
			const probe = await run(ssh, sshArgs, {
				timeoutMs: cfg.sshTimeoutMs,
				signal,
				input: script,
				env: cfg.childEnv,
			});
			check();
			if (probe.code === 0) return { kind: "ok", stdout: probe.stdout };
			const why = sshFailureText(probe, device.host);
			if (classifySshFailure(probe) !== "connection") return { kind: "failed", code: "unreachable", message: why };
			const wait = cfg.retryDelaysMs[retry];
			if (wait === undefined) return { kind: "unreachable", reason: why };
			sink.line("verify", `${why}; retrying in ${String(Math.round(wait / 1000))} s`);
			await sleep(wait, signal);
		}
	};

	/** true when doctor ran and exited 0 (worth one more try); else the final message. */
	const heal = async (reason: string): Promise<true | string> => {
		doctorRan = true;
		const devbox = isAwsDevboxHost(device.host) ? which("devbox", cfg.searchPath) : undefined;
		const help =
			devbox === undefined
				? undefined
				: await run(devbox, ["help"], { timeoutMs: 15_000, signal, env: cfg.childEnv });
		check();
		if (devbox === undefined || help === undefined || !doctorSupported(`${help.stdout}\n${help.stderr}`)) {
			return unreachableMessage({ device: device.device, host: device.host, reason });
		}
		sink.line("sync", `${what} did not answer (${reason}); running devbox doctor --fix`);
		const result = await run(devbox, [...devboxBoxArgs(device.host), "doctor", "--fix"], {
			timeoutMs: cfg.doctorTimeoutMs,
			signal,
			env: cfg.childEnv,
			onLine: (line) => sink.line("sync", `devbox doctor · ${line}`),
		});
		check();
		const checks = parseDoctor(`${result.stdout}\n${result.stderr}`);
		doctor = checks.length > 0 ? checks : undefined;
		verdict = parseVerdict(result.stdout);
		if (result.code === 0) return true;
		return unreachableMessage({
			device: device.device,
			host: device.host,
			reason,
			...(doctor === undefined ? {} : { doctor }),
			...(verdict === undefined ? {} : { verdict }),
		});
	};

	const reach = async (label: string): Promise<Attempt> => {
		let attempt = await syncAndProbe(label);
		if (attempt.kind === "unreachable" && !doctorRan) {
			const healed = await heal(attempt.reason);
			if (healed !== true) return { kind: "failed", code: "unreachable", message: healed };
			attempt = await syncAndProbe(`${label} (after devbox doctor --fix)`);
		}
		if (attempt.kind !== "unreachable") return attempt;
		return {
			kind: "failed",
			code: "unreachable",
			message: unreachableMessage({
				device: device.device,
				host: device.host,
				reason: attempt.reason,
				...(doctor === undefined ? {} : { doctor }),
				...(verdict === undefined ? {} : { verdict }),
			}),
		};
	};

	let probe: RemoteProbe | undefined;
	let local: { size: number; sha: string } | undefined;
	for (let attempt = 1; attempt <= 2; attempt++) {
		local = await fileDigest(input.sessionFile);
		check();
		const reached = await reach(attempt === 1 ? `Syncing to ${what}` : `Syncing to ${what} again`);
		if (reached.kind !== "ok")
			return fail(
				reached.kind === "failed" ? reached.code : "unreachable",
				reached.kind === "failed" ? reached.message : reached.reason,
			);
		probe = parseProbe(reached.stdout);
		const state = compareCopies(local, probe);
		const after = await fileDigest(input.sessionFile);
		const movedLocally = after.sha !== local.sha;
		if (state === "match" && !movedLocally) break;
		if (state === "ahead") {
			return fail(
				"ahead",
				`The copy on ${what} is newer (${String(probe.size)} B vs ${String(local.size)} B here): this session already continued there. Resume it there instead.`,
			);
		}
		if (state === "diverged") {
			return fail(
				"diverged",
				`The copy on ${what} has the same size but different content; refusing to overwrite either side.`,
			);
		}
		if (attempt === 2) {
			const why = movedLocally
				? "the transcript here kept changing"
				: state === "missing"
					? `the transcript never reached ${what} (is its phi-sessions sync set up?)`
					: `the copy on ${what} is still behind`;
			return fail("sync", `The transcript is not in sync after two passes: ${why}.`);
		}
		sink.line(
			"verify",
			state === "missing" ? "Transcript not there yet; syncing again" : "Copy is behind; syncing again",
		);
	}
	if (probe === undefined || local === undefined || probe.path === undefined)
		return fail("internal", "No probe result.");
	const remoteCwd = probe.cwd ?? probe.home;
	if (!remoteCwd) return fail("internal", `Could not read the home folder on ${what}.`);
	sink.phase("verify", "done", `Transcript verified on ${what} (${formatBytes(local.size)})`, 100);
	return {
		ok: true,
		device,
		remotePath: probe.path,
		remoteCwd,
		cwdFallback: probe.cwd === undefined,
		probe,
		local,
	};
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${String(bytes)} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
