/**
 * Remote threads on the overseer board: threads that the `ro` CLI (the /remote-overseer skill)
 * runs on another machine (a `db device`: `aws` = the devbox, `macmini`, …) for this overseer
 * session. phi does not manage them (`ro` does, over ssh); it only shows them on the same board,
 * footer and `/threads` as its own threads, marked with where they run.
 *
 * Two files under `<agentDir>/remote-overseer/`, both written by `ro` and keyed by this overseer's
 * session id (`ro` keys them by `$PI_SESSION_ID`, the id phi gives its bash tool):
 *
 * - `<id>.json`: ro's registry (threads, device, model, state, watcher bookkeeping `w`);
 * - `<id>.live.json`: the watcher's last poll of each device hub, written every poll:
 *   `{ version: 1, updatedAt, pollSeconds, devices: { <device>: { dest, polledAt, ok, error? } },
 *      sessions: { <sessionId>: SessionSummary } }`.
 *
 * Without the live file (an older `ro`, or before the first poll) the board falls back to the
 * registry's last-known state, dated by the registry's mtime (the watcher rewrites it every poll).
 * A device whose last good poll is older than three poll intervals (at least 90 s) is shown as
 * stale: its rows keep their last-known state and the header says so.
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { SessionStatus, SessionSummary } from "../../remote/protocol.ts";
import { DEFAULT_WATCH, type ThreadRecord, type ThreadState } from "./types.ts";

export const REMOTE_OVERSEER_DIR = "remote-overseer";
/** How often the board re-checks ro's files (two stat calls). */
export const REMOTE_CHECK_MS = 3_000;
const DEFAULT_POLL_SECONDS = 30;
const MIN_STALE_MS = 90_000;

/** One device as the board shows it. */
export interface RemoteDevice {
	name: string;
	/** ssh target (`farce@devbox`). */
	dest?: string;
	/** Last successful poll of the device hub (epoch ms). */
	polledAt?: number;
	/** The last poll failed. */
	error?: string;
	/** A device with no successful poll for this long is stale (see `deviceStale`). */
	staleAfterMs: number;
}

/** No successful poll for three intervals: its rows show last-known state. Moves with the clock. */
export function deviceStale(device: RemoteDevice, now: number): boolean {
	return device.polledAt !== undefined && now - device.polledAt > device.staleAfterMs;
}

export interface RemoteThreads {
	/** Unclosed remote threads, in ro's registry order, each with `remote` set. */
	records: ThreadRecord[];
	/** Live summaries of those threads (last known when a device is stale). */
	live: Map<string, SessionSummary>;
	/** Devices of the unclosed threads. */
	devices: Map<string, RemoteDevice>;
}

export const EMPTY_REMOTE: RemoteThreads = Object.freeze({
	records: [],
	live: new Map(),
	devices: new Map(),
}) as RemoteThreads;

export function remoteRegistryPath(agentDir: string, overseerSessionId: string): string {
	return join(agentDir, REMOTE_OVERSEER_DIR, `${overseerSessionId}.json`);
}

export function remoteLivePath(agentDir: string, overseerSessionId: string): string {
	return join(agentDir, REMOTE_OVERSEER_DIR, `${overseerSessionId}.live.json`);
}

function readJson(path: string): Record<string, unknown> | undefined {
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

function obj(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function str(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function status(value: unknown): SessionStatus | undefined {
	return value === "working" || value === "idle" ? value : undefined;
}

/** A ro registry thread as a board record; undefined when it is closed or malformed. */
function toRecord(raw: unknown): ThreadRecord | undefined {
	const thread = obj(raw);
	const name = str(thread.name);
	const sessionId = str(thread.sessionId);
	const device = str(thread.device);
	if (!name || !sessionId || !device || thread.state === "closed") return undefined;
	const w = obj(thread.w);
	const watch = obj(thread.watch);
	const provider = str(thread.provider);
	const modelId = str(thread.modelId);
	const exited = w.status === "exited" || w.exitNotified === true;
	const state: ThreadState = exited ? "exited" : "running";
	const stallMinutes = num(watch.stallMinutes);
	return {
		name,
		sessionId,
		backend: str(thread.tmux) || str(thread.shell) ? "tmux" : "external",
		...(thread.adopted === true ? { adopted: true } : {}),
		cwd: str(thread.cwd) ?? "",
		...(provider && modelId && provider !== "-" ? { model: `${provider}/${modelId}` } : {}),
		...(str(thread.thinking) ? { thinking: str(thread.thinking) } : {}),
		...(str(thread.tmux) ? { tmuxSession: str(thread.tmux) } : {}),
		createdAt: num(thread.createdAt) ?? 0,
		watch: {
			onIdle: watch.onIdle !== false,
			stallMinutes: stallMinutes !== undefined && stallMinutes >= 0 ? stallMinutes : DEFAULT_WATCH.stallMinutes,
			heartbeatMinutes: 0,
		},
		state,
		// A thread ro reported missing (never registered in 5 min) shows as missing, not starting.
		registered: w.seen === true || w.missingNotified === true,
		...(status(w.status) ? { lastStatus: status(w.status) } : {}),
		...(num(w.lastActivityAt) !== undefined ? { lastActivityAt: num(w.lastActivityAt) } : {}),
		...(str(w.lastError) ? { lastError: str(w.lastError) } : {}),
		...(exited ? { exitedAt: num(w.lastActivityAt) } : {}),
		remote: { device },
	};
}

/** Last-known summary from ro's watcher bookkeeping, for a thread the live file does not cover. */
function fallbackSummary(record: ThreadRecord): SessionSummary | undefined {
	if (record.state !== "running" || !record.lastStatus) return undefined;
	const slash = record.model?.indexOf("/") ?? -1;
	return {
		sessionId: record.sessionId,
		name: record.name,
		cwd: record.cwd,
		host: record.remote?.device ?? "",
		pid: 0,
		kind: "interactive",
		status: record.lastStatus,
		startedAt: record.createdAt,
		lastActivityAt: record.lastActivityAt ?? record.createdAt,
		...(record.model && slash > 0
			? { model: { provider: record.model.slice(0, slash), id: record.model.slice(slash + 1) } }
			: {}),
		...(record.thinking ? { thinkingLevel: record.thinking } : {}),
		...(record.lastError ? { lastError: record.lastError } : {}),
	};
}

function validSummary(raw: unknown, sessionId: string): SessionSummary | undefined {
	const summary = obj(raw);
	if (summary.sessionId !== sessionId || !status(summary.status)) return undefined;
	return {
		...(summary as unknown as SessionSummary),
		lastActivityAt: num(summary.lastActivityAt) ?? 0,
		startedAt: num(summary.startedAt) ?? 0,
	};
}

/**
 * The remote threads of overseer `overseerSessionId`, from ro's registry and live snapshot.
 * Never throws: missing or unreadable files mean no remote threads.
 */
export function readRemoteThreads(agentDir: string, overseerSessionId: string): RemoteThreads {
	const registry = readJson(remoteRegistryPath(agentDir, overseerSessionId));
	const threads = Array.isArray(registry?.threads) ? registry.threads : [];
	const records = threads.map(toRecord).filter((record): record is ThreadRecord => record !== undefined);
	if (records.length === 0) return EMPTY_REMOTE;

	const feed = readJson(remoteLivePath(agentDir, overseerSessionId));
	const snapshot = feed ?? {};
	const sessions = obj(snapshot.sessions);
	let registryTime: number | undefined;
	if (!feed) {
		try {
			registryTime = statSync(remoteRegistryPath(agentDir, overseerSessionId)).mtimeMs;
		} catch {
			registryTime = undefined;
		}
	}
	const knownDevices = obj(snapshot.devices);
	const pollSeconds = num(snapshot.pollSeconds) ?? num(registry?.pollSeconds) ?? DEFAULT_POLL_SECONDS;
	const staleAfter = Math.max(MIN_STALE_MS, 3 * pollSeconds * 1000);

	const devices = new Map<string, RemoteDevice>();
	for (const record of records) {
		const name = record.remote?.device as string;
		if (devices.has(name)) continue;
		const info = obj(knownDevices[name]);
		const polledAt = num(info.polledAt) ?? registryTime;
		const error = info.ok === false ? (str(info.error) ?? "device hub unreachable") : undefined;
		devices.set(name, {
			name,
			...(str(info.dest) ? { dest: str(info.dest) } : {}),
			...(polledAt !== undefined ? { polledAt } : {}),
			...(error ? { error } : {}),
			staleAfterMs: staleAfter,
		});
	}

	const live = new Map<string, SessionSummary>();
	for (const record of records) {
		const device = devices.get(record.remote?.device as string);
		if (device?.dest && record.remote) record.remote.dest = device.dest;
		const polled = num(obj(knownDevices[record.remote?.device as string]).polledAt) !== undefined;
		const summary =
			validSummary(sessions[record.sessionId], record.sessionId) ??
			// Polled by the feed and absent means gone (exited/missing); otherwise use what ro last saw.
			(polled ? undefined : fallbackSummary(record));
		if (summary) live.set(record.sessionId, summary);
	}
	return { records, live, devices };
}

/** `aws 1 working · 1 idle` per device, for the footer status; undefined without remote threads. */
export function remoteStatusText(remote: RemoteThreads, now: number): string | undefined {
	if (remote.records.length === 0) return undefined;
	const parts: string[] = [];
	for (const device of remote.devices.values()) {
		const records = remote.records.filter((record) => record.remote?.device === device.name);
		const counts = { working: 0, idle: 0, starting: 0, exited: 0, missing: 0 };
		for (const record of records) {
			const summary = remote.live.get(record.sessionId);
			if (record.state === "exited") counts.exited++;
			else if (summary) counts[summary.status]++;
			else if (!record.registered) counts.starting++;
			else counts.missing++;
		}
		const detail = (["working", "idle", "starting", "exited", "missing"] as const)
			.filter((key) => counts[key] > 0)
			.map((key) => `${counts[key]} ${key}`)
			.join(" · ");
		const problem = device.error ? " (unreachable)" : deviceStale(device, now) ? " (stale)" : "";
		parts.push(`${device.name} ${detail}${problem}`);
	}
	return parts.join(" · ");
}

/**
 * Watches ro's two files for one overseer session (a stat of each every few seconds) and calls
 * `onChange` when either changes. Inert until `bind`; the timer never keeps the process alive.
 */
export class RemoteThreadSource {
	current: RemoteThreads = EMPTY_REMOTE;
	private overseerSessionId: string | undefined;
	private signature = "";
	private timer: ReturnType<typeof setInterval> | undefined;
	private readonly agentDir: () => string;
	private readonly now: () => number;
	private readonly onChange: () => void;
	private readonly intervalMs: number;

	constructor(options: { agentDir: () => string; now: () => number; onChange: () => void; intervalMs?: number }) {
		this.agentDir = options.agentDir;
		this.now = options.now;
		this.onChange = options.onChange;
		this.intervalMs = options.intervalMs ?? REMOTE_CHECK_MS;
	}

	/** Follow `overseerSessionId`'s files (re-read now); `poll` false reads once, no timer. */
	bind(overseerSessionId: string, poll = true): void {
		if (this.overseerSessionId !== overseerSessionId) {
			this.overseerSessionId = overseerSessionId;
			this.signature = "";
		}
		this.check();
		if (poll && !this.timer) {
			this.timer = setInterval(() => this.check(), this.intervalMs);
			this.timer.unref?.();
		}
	}

	/**
	 * Re-read the files when they changed, and report a device going stale (its watcher stopped
	 * writing) even when they did not; true when anything changed.
	 */
	check(): boolean {
		const id = this.overseerSessionId;
		if (!id) return false;
		const dir = this.agentDir();
		const files = [remoteRegistryPath(dir, id), remoteLivePath(dir, id)]
			.map((path) => {
				try {
					const stat = statSync(path);
					return `${stat.mtimeMs}:${stat.size}`;
				} catch {
					return "-";
				}
			})
			.join("|");
		const filesChanged = !this.signature.startsWith(`${files}#`);
		const current = filesChanged ? (files === "-|-" ? EMPTY_REMOTE : readRemoteThreads(dir, id)) : this.current;
		const now = this.now();
		const stale = [...current.devices.values()].map((device) => (deviceStale(device, now) ? 1 : 0)).join("");
		const signature = `${files}#${stale}`;
		if (signature === this.signature) return false;
		const hadThreads = this.current.records.length > 0;
		this.signature = signature;
		this.current = current;
		if (hadThreads || this.current.records.length > 0) {
			try {
				this.onChange();
			} catch {
				// the board is advisory
			}
		}
		return true;
	}

	dispose(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		this.overseerSessionId = undefined;
		this.current = EMPTY_REMOTE;
		this.signature = "";
	}
}
