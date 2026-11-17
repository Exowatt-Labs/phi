/**
 * Read hub.log back for `phi remote doctor`: split it into hub runs (each starts with `hub <id>
 * listening on`) and join the app-connection lines of each run (conn-log.ts formats) by their
 * connection number. Numbers restart with every run, so joining never crosses a run boundary.
 * Pure parsing: the caller reads the files.
 */

import { formatDuration } from "./conn-log.ts";

/** One `app #N` connection as hub.log tells it. */
export interface LoggedConnection {
	conn: number;
	/** Epoch ms of the first line about it (normally `connected from`). */
	firstAt: number;
	/** `ip:port` of the phone (direct connections only). */
	remote?: string;
	/** The phone's Tailscale/LAN IP; unset for a connection through the relay. */
	ip?: string;
	/** Heliograph: the relay node the connection came through (`via relay <node>`). */
	relayNode?: string;
	deviceId?: string;
	deviceName?: string;
	helloOk: boolean;
	/** Reason of `hello failed`, e.g. `unknown device token`. */
	helloFailed?: string;
	missedPongs: number;
	/** A missed-pong line said `last pong never`: not one keepalive came back. */
	pongNever: boolean;
	/** `client`, `server`, `ping-timeout`, `lost`. */
	closedBy?: string;
	closeCode?: number;
	closeReason?: string;
	closedAt?: number;
}

export interface HubRun {
	hubId?: string;
	/** Epoch ms of the `listening on` line; undefined for lines before the first one (a rotated head). */
	startedAt?: number;
	stoppedAt?: number;
	connections: LoggedConnection[];
}

/**
 * How a connection ended:
 * - `open`: no close line (still connected, or the hub died).
 * - `closed`: closed cleanly by the app or the hub.
 * - `one-way`: hello ok, then never a keepalive pong before it died: packets from the phone arrive
 *   but nothing gets back.
 * - `went-quiet`: pongs came, then stopped (phone locked, app suspended, network changed).
 * - `dropped`: TCP ended without a close frame.
 * - `refused`: hello failed.
 * - `spare`: closed before hello, or "Not needed" (the app raced two URLs; this one lost).
 */
export type ConnectionOutcome = "open" | "closed" | "one-way" | "went-quiet" | "dropped" | "refused" | "spare";

const TIMESTAMP = /^\[(\d{4}-\d\d-\d\dT[\d:.]+Z)\] (.*)$/;
/** Where a record starts, also mid-line: a line cut short (disk full) has the next record glued on. */
const RECORD_START = /\[\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z\] /g;
const RUN_START = /^hub (\S+) listening on /;
const CONNECT = /^app #(\d+) connected from (\S+) on /;
const CONNECT_RELAY = /^app #(\d+) connected via relay (\S+)/;
const HELLO_OK = /^app #(\d+) hello ok: (\S+) "([^"]*)"/;
const HELLO_FAILED = /^app #(\d+) hello failed (?:from (\S+)|via relay (\S+)): (.*), close \d+, after /;
const MISSED_PONG = /^app #(\d+) missed pong \d+\/\d+.* from (\S+), last pong (never|.+ ago)$/;
const CLOSED = /^app #(\d+) closed by (\S+): (.*), code (\d+)(?: "(.*)")?, after \S+$/;
const SUPPRESSED = / \(\+\d+ suppressed\)$/;

/** `100.64.0.5:53122` → `100.64.0.5`; `[fd7a::1]:53122` → `fd7a::1`. */
export function hostOf(address: string): string {
	if (address.startsWith("[")) return address.slice(1, address.indexOf("]"));
	const colon = address.lastIndexOf(":");
	return colon > 0 ? address.slice(0, colon) : address;
}

/**
 * hub.log text → `[timestamp] message` records. Normally one per line, but a write cut short (e.g.
 * `ENOSPC` while the disk was full) leaves no newline, so the next record starts mid-line:
 * `[t1] could not save devices.json: ENOSP[t2] hub <id> listening on …` is two records.
 */
export function hubLogRecords(text: string): string[] {
	const records: string[] = [];
	for (const line of text.split("\n")) {
		const starts = [...line.matchAll(RECORD_START)].map((m) => m.index);
		for (let i = 0; i < starts.length; i++) records.push(line.slice(starts[i], starts[i + 1]).trimEnd());
	}
	return records;
}

/** Parse hub.log text (hub.log.1 followed by hub.log) into runs, oldest first. */
export function parseHubLog(text: string): HubRun[] {
	const runs: HubRun[] = [{ connections: [] }];
	let byConn = new Map<number, LoggedConnection>();
	const connection = (n: string, at: number): LoggedConnection => {
		const conn = Number(n);
		let c = byConn.get(conn);
		if (!c) {
			c = { conn, firstAt: at, helloOk: false, missedPongs: 0, pongNever: false };
			byConn.set(conn, c);
			runs[runs.length - 1].connections.push(c);
		}
		return c;
	};
	const from = (c: LoggedConnection, address: string) => {
		c.remote ??= address;
		c.ip ??= hostOf(address);
	};
	for (const record of hubLogRecords(text)) {
		const stamped = TIMESTAMP.exec(record);
		if (!stamped) continue;
		const at = Date.parse(stamped[1]);
		const line = stamped[2].replace(SUPPRESSED, "");
		if (line === "hub stopped") {
			runs[runs.length - 1].stoppedAt = at;
			continue;
		}
		const start = RUN_START.exec(line);
		if (start) {
			const current = runs[runs.length - 1];
			const run: HubRun = { hubId: start[1], startedAt: at, connections: [] };
			if (current.startedAt === undefined && current.connections.length === 0) runs[runs.length - 1] = run;
			else runs.push(run);
			byConn = new Map();
			continue;
		}
		if (!line.startsWith("app #")) continue;
		const connect = CONNECT.exec(line);
		if (connect) {
			from(connection(connect[1], at), connect[2]);
			continue;
		}
		const viaRelay = CONNECT_RELAY.exec(line);
		if (viaRelay) {
			connection(viaRelay[1], at).relayNode = viaRelay[2];
			continue;
		}
		const hello = HELLO_OK.exec(line);
		if (hello) {
			const c = connection(hello[1], at);
			c.helloOk = true;
			c.deviceId = hello[2];
			c.deviceName = hello[3];
			continue;
		}
		const failed = HELLO_FAILED.exec(line);
		if (failed) {
			const c = connection(failed[1], at);
			if (failed[2]) from(c, failed[2]);
			else c.relayNode ??= failed[3];
			c.helloFailed = failed[4];
			continue;
		}
		const pong = MISSED_PONG.exec(line);
		if (pong) {
			const c = connection(pong[1], at);
			from(c, pong[2]);
			c.missedPongs++;
			if (pong[3] === "never") c.pongNever = true;
			continue;
		}
		const closed = CLOSED.exec(line);
		if (closed) {
			const c = connection(closed[1], at);
			const before = /^before hello, from (\S+)$/.exec(closed[3]);
			if (before) from(c, before[1]);
			c.closedBy = closed[2];
			c.closeCode = Number(closed[4]);
			c.closeReason = closed[5];
			c.closedAt = at;
		}
	}
	return runs;
}

export function connectionOutcome(c: LoggedConnection): ConnectionOutcome {
	if (c.helloFailed !== undefined) return "refused";
	if (!c.helloOk || c.closeReason === "Not needed") return "spare";
	if (c.closedBy === undefined) return "open";
	if (c.closedBy === "client" || c.closedBy === "server") return "closed";
	if (c.pongNever) return "one-way";
	return c.closedBy === "ping-timeout" ? "went-quiet" : "dropped";
}

/** `connected, never answered a keepalive; ping-timeout after 1m20s` (`via relay n1: …` through the relay). */
export function describeConnection(c: LoggedConnection, outcome = connectionOutcome(c)): string {
	const text = describeOutcome(c, outcome);
	return c.relayNode !== undefined ? `via relay ${c.relayNode}: ${text}` : text;
}

function describeOutcome(c: LoggedConnection, outcome: ConnectionOutcome): string {
	const after = c.closedAt === undefined ? "" : ` after ${formatDuration(c.closedAt - c.firstAt)}`;
	const reason = c.closeReason ? ` "${c.closeReason}"` : "";
	switch (outcome) {
		case "open":
			return "connected (no close line)";
		case "closed":
			return `closed by the ${c.closedBy === "client" ? "app" : "hub"}${reason}${after}`;
		case "one-way":
			return `hello ok, then never answered a keepalive; ${c.closedBy}${after}`;
		case "went-quiet":
			return `answered keepalives, then went quiet; ping-timeout${after}`;
		case "dropped":
			return `connection dropped (no close frame)${after}`;
		case "refused":
			return `refused: ${c.helloFailed}`;
		case "spare":
			return `spare connection, closed${reason}${after}`;
	}
}

/** The run that belongs to a hub started at `startedAt` (its `listening on` line comes right after). */
export function runStartedAt(runs: readonly HubRun[], startedAt: number): HubRun | undefined {
	for (let i = runs.length - 1; i >= 0; i--) {
		const run = runs[i];
		if (run.startedAt !== undefined && run.startedAt >= startedAt - 5_000 && run.startedAt <= startedAt + 120_000)
			return run;
	}
	return undefined;
}

export interface DeviceHistory {
	/** Most recent direct (Tailscale/LAN) hello-ok connection of the device in any run. */
	last?: LoggedConnection;
	/** Most recent hello-ok connection through the Heliograph relay, in any run. */
	lastRelay?: LoggedConnection;
	/** The device's connections in `run` that count (not spare), newest first. */
	recent: { connection: LoggedConnection; outcome: ConnectionOutcome }[];
}

export function deviceHistory(runs: readonly HubRun[], deviceId: string, run: HubRun | undefined): DeviceHistory {
	let last: LoggedConnection | undefined;
	let lastRelay: LoggedConnection | undefined;
	for (const r of runs) {
		for (const c of r.connections) {
			if (c.deviceId !== deviceId || !c.helloOk) continue;
			if (c.relayNode !== undefined) {
				if (!lastRelay || c.firstAt >= lastRelay.firstAt) lastRelay = c;
			} else if (!last || c.firstAt >= last.firstAt) last = c;
		}
	}
	const recent = (run?.connections ?? [])
		.filter((c) => c.deviceId === deviceId)
		.map((connection) => ({ connection, outcome: connectionOutcome(connection) }))
		.filter((entry) => entry.outcome !== "spare")
		.reverse();
	return { last, ...(lastRelay ? { lastRelay } : {}), recent };
}

/**
 * Verdict over a device's recent connections: the newest one decides, except that a connection
 * that merely went quiet or dropped right after a one-way one is still one-way.
 */
export function deviceVerdict(recent: DeviceHistory["recent"]): ConnectionOutcome | undefined {
	const newest = recent[0];
	if (!newest) return undefined;
	if (
		(newest.outcome === "went-quiet" || newest.outcome === "dropped") &&
		recent.slice(0, 3).some((entry) => entry.outcome === "one-way")
	)
		return "one-way";
	return newest.outcome;
}

/** Hello failures in `run` per phone IP whose last word was a failure (no later hello ok from it). */
export function refusedApps(run: HubRun | undefined): { ip: string; count: number; reason: string; at: number }[] {
	const byIp = new Map<string, { ip: string; count: number; reason: string; at: number }>();
	for (const c of run?.connections ?? []) {
		if (!c.ip) continue;
		if (c.helloOk) byIp.delete(c.ip);
		else if (c.helloFailed !== undefined) {
			const entry = byIp.get(c.ip) ?? { ip: c.ip, count: 0, reason: c.helloFailed, at: c.firstAt };
			entry.count++;
			entry.reason = c.helloFailed;
			entry.at = c.firstAt;
			byIp.set(c.ip, entry);
		}
	}
	return [...byIp.values()];
}
