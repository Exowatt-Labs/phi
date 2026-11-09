/**
 * `phi remote doctor`: the hub.log reader (runs, per-run connection numbers, how each connection
 * ended) on lines copied from a real devbox hub.log (the 2026-11-09 one-way incident), the
 * Tailscale output parsers, and the checks / output / exit code with the hub and Tailscale stubbed.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type DoctorDeps,
	doctor,
	formatDoctorReport,
	parseNetcheckUdp,
	parsePing,
	parseTailscaleStatus,
	runDoctor,
} from "../src/remote/doctor.ts";
import type { HubStatus } from "../src/remote/hub/frames.ts";
import {
	connectionOutcome,
	deviceHistory,
	deviceVerdict,
	type HubRun,
	parseHubLog,
	refusedApps,
	runStartedAt,
} from "../src/remote/hub/hub-log.ts";
import type { CommandResult } from "../src/remote/hub/network.ts";
import type { DeviceInfo } from "../src/remote/protocol.ts";

const FIXTURES = join(__dirname, "fixtures", "remote-hub-log");
// hub.log.1 (rotated, starts mid-run) followed by hub.log, as the doctor reads them.
const LOG = readFileSync(join(FIXTURES, "hub.log.1"), "utf8") + readFileSync(join(FIXTURES, "hub.log"), "utf8");
const PHONE = "dev_bf71d9066541";
const PHONE_IP = "100.124.10.58";
const at = (iso: string) => Date.parse(iso);
const conn = (run: HubRun, n: number) => {
	const c = run.connections.find((x) => x.conn === n);
	if (!c) throw new Error(`no #${n}`);
	return c;
};

describe("parseHubLog", () => {
	const runs = parseHubLog(LOG);

	it("splits runs at `hub <id> listening on`, keeping a rotated head as a run without a start", () => {
		expect(runs.map((r) => r.startedAt && new Date(r.startedAt).toISOString())).toEqual([
			undefined,
			"2026-11-04T23:36:08.534Z",
			"2026-11-06T23:38:35.263Z",
			"2026-11-09T14:21:30.081Z",
			"2026-11-09T14:24:53.208Z",
		]);
		// hub.log continues the run hub.log.1 ended in (copy-truncate), so its `hub stopped` lands there.
		expect(runs[1].stoppedAt).toBe(at("2026-11-06T23:38:34.495Z"));
		expect(runs[3].connections).toEqual([]);
		expect(runs[3].stoppedAt).toBe(at("2026-11-09T14:24:19.293Z"));
	});

	it("joins `app #N` lines within one run only: numbers restart with the hub", () => {
		const head = conn(runs[0], 1);
		expect(head).toMatchObject({ ip: "100.81.216.52", helloOk: false, helloFailed: "unknown device token" });
		const restarted = conn(runs[1], 1);
		expect(restarted).toMatchObject({ ip: PHONE_IP, remote: `${PHONE_IP}:55177`, deviceId: PHONE, helloOk: true });
		expect(restarted.helloFailed).toBeUndefined();
		expect(connectionOutcome(restarted)).toBe("dropped");
	});

	it("classifies the one-way pattern: hello ok, `last pong never`, then ping-timeout or lost", () => {
		const last = runs[4];
		expect(connectionOutcome(conn(last, 2))).toBe("one-way");
		expect(conn(last, 2)).toMatchObject({
			pongNever: true,
			missedPongs: 2,
			closedBy: "ping-timeout",
			closeCode: 1001,
		});
		expect(connectionOutcome(conn(last, 4))).toBe("one-way");
		expect(connectionOutcome(conn(runs[2], 9))).toBe("one-way"); // closed by lost after `last pong never`
		// The URL race loser ("Not needed") and a socket that never said hello do not count.
		expect(connectionOutcome(conn(last, 1))).toBe("spare");
		expect(connectionOutcome(conn(last, 3))).toBe("spare");
		const history = deviceHistory(runs, PHONE, last);
		expect(history.recent.map((r) => [r.connection.conn, r.outcome])).toEqual([
			[4, "one-way"],
			[2, "one-way"],
		]);
		expect(deviceVerdict(history.recent)).toBe("one-way");
		expect(history.last).toMatchObject({ conn: 4, ip: PHONE_IP });
	});

	it("treats an app-initiated close (App in background) as healthy, and pongs-then-silence as quiet", () => {
		const run = runs[2];
		expect(conn(run, 1)).toMatchObject({ closedBy: "client", closeReason: "App in background" });
		expect(connectionOutcome(conn(run, 1))).toBe("closed");
		expect(connectionOutcome(conn(run, 2))).toBe("spare");
		expect(connectionOutcome(conn(run, 5))).toBe("went-quiet"); // pongs 40 s ago, then ping-timeout
		expect(connectionOutcome(conn(runs[0], 5))).toBe("closed");
		expect(connectionOutcome(conn(runs[0], 8))).toBe("went-quiet");
		const healthy = deviceHistory(runs, PHONE, { connections: run.connections.slice(0, 3) });
		expect(deviceVerdict(healthy.recent)).toBe("closed");
	});

	it("keeps a quiet/dropped newest connection one-way when a recent one was one-way", () => {
		const one = { connection: conn(runs[4], 4), outcome: "one-way" as const };
		const quiet = { connection: conn(runs[2], 5), outcome: "went-quiet" as const };
		expect(deviceVerdict([quiet, one])).toBe("one-way");
		expect(deviceVerdict([quiet])).toBe("went-quiet");
		expect(deviceVerdict([])).toBeUndefined();
	});

	it("finds the run of a running hub by its start time, and nothing for a hub not in the log", () => {
		expect(runStartedAt(runs, at("2026-11-09T14:24:53.100Z"))).toBe(runs[4]);
		expect(runStartedAt(runs, at("2026-11-09T14:21:30.000Z"))).toBe(runs[3]);
		expect(runStartedAt(runs, at("2026-11-10T00:00:00.000Z"))).toBeUndefined();
	});

	it("reports apps refused at hello per IP, unless the IP later said hello ok", () => {
		expect(refusedApps(runs[0])).toEqual([
			{ ip: "100.81.216.52", count: 1, reason: "unknown device token", at: at("2026-11-04T21:52:03.781Z") },
		]);
		expect(refusedApps(runs[4])).toEqual([]);
	});
});

const result = (stdout: string, stderr = "", code: number | null = 0, timedOut = false): CommandResult => ({
	code,
	stdout,
	stderr,
	timedOut,
	missing: false,
});

describe("Tailscale output", () => {
	it("parses tailscale ping: direct, DERP, no reply", () => {
		expect(parsePing(result("pong from devbox-farce (100.111.138.122) via 13.222.170.121:41641 in 31ms\n"))).toEqual({
			result: "direct",
			via: "13.222.170.121:41641",
			ms: 31,
		});
		expect(
			parsePing(
				result(
					"pong from iphone171 (100.124.10.58) via DERP(mia) in 88ms\n",
					"direct connection not established",
					1,
				),
			),
		).toEqual({ result: "relay", via: "DERP(mia)", ms: 88 });
		expect(parsePing(result('ping "100.124.10.58" timed out\n', "2026/11/09 11:14:36 no reply\n", 1))).toEqual({
			result: "no-reply",
		});
		expect(parsePing(result("", "", null, true))).toEqual({ result: "no-reply" });
		expect(parsePing(result("", "no matching peer\n", 1))).toEqual({ result: "error", message: "no matching peer" });
	});

	it("parses netcheck UDP and status", () => {
		expect(parseNetcheckUdp('{"UDP":true,"IPv4":true}')).toBe(true);
		expect(parseNetcheckUdp('2026/11/09 portmap: x\n{"UDP":false}')).toBe(false);
		expect(parseNetcheckUdp("Report:\n")).toBeUndefined();
		const status = parseTailscaleStatus(tailscaleStatus());
		expect(status).toMatchObject({
			backendState: "Running",
			ip: "100.111.138.122",
			dnsName: "devbox-farce.tailb0ea37.ts.net",
		});
		expect(status?.peers[0]).toEqual({ name: "iphone171", os: "iOS", online: true, ips: [PHONE_IP, "fd7a::1"] });
		expect(parseTailscaleStatus("not json")).toBeUndefined();
	});
});

function tailscaleStatus(state = "Running"): string {
	return JSON.stringify({
		BackendState: state,
		Self: { DNSName: "devbox-farce.tailb0ea37.ts.net.", TailscaleIPs: ["100.111.138.122", "fd7a::2"] },
		Peer: {
			k1: {
				HostName: "localhost",
				DNSName: "iphone171.tailb0ea37.ts.net.",
				OS: "iOS",
				Online: true,
				TailscaleIPs: [PHONE_IP, "fd7a::1"],
			},
		},
	});
}

const phone: DeviceInfo = {
	id: PHONE,
	name: "iPhone",
	platform: "ios",
	createdAt: at("2026-10-30T15:10:15Z"),
	lastSeenAt: at("2026-11-09T15:20:32Z"),
	push: true,
	connected: false,
};

function hubStatus(overrides: Partial<HubStatus> = {}): HubStatus {
	return {
		hubId: "a8ec3ca6d2f76b20",
		name: "devbox-farce",
		pid: 1176,
		version: "1.4.0-exo.18",
		port: 7717,
		binds: ["127.0.0.1", "100.111.138.122"],
		urls: ["http://100.111.138.122:7717"],
		startedAt: at("2026-11-09T14:24:53.200Z"),
		sessions: [],
		devices: [phone],
		apps: 0,
		push: true,
		allowRoots: [],
		...overrides,
	};
}

function deps(options: { hub?: HubStatus; ping?: string; cli?: string; now?: string } = {}): DoctorDeps & {
	calls: string[][];
} {
	const calls: string[][] = [];
	return {
		calls,
		cliVersion: "1.4.0-exo.18",
		now: at(options.now ?? "2026-11-09T16:00:00Z"),
		probeHub: async () => options.hub,
		storedDevices: () => [phone],
		readHubLog: () => LOG,
		tailscaleCli: async () => ("cli" in options ? options.cli : "tailscale"),
		run: async (_bin, args) => {
			calls.push(args);
			if (args[0] === "status") return result(tailscaleStatus());
			if (args[0] === "netcheck") return result('{"UDP":true}');
			if (args[0] === "ping")
				return result(options.ping ?? "", options.ping ? "" : "no reply\n", options.ping ? 0 : 1);
			return result("", "unexpected", 1);
		},
		getJson: async () => ({ hubId: "a8ec3ca6d2f76b20", hubVersion: "1.4.0-exo.18" }),
	};
}

const plain = (lines: string[]) => lines.join("\n").replace(/\u001b\[[0-9;]*m/g, "");

describe("runDoctor", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("explains the 2026-11-09 incident: one-way connections and no ping reply (exit code 2)", async () => {
		const d = deps({ hub: hubStatus() });
		const report = await runDoctor(d);
		const text = plain(formatDoctorReport(report));
		expect(report.fails).toBe(2);
		expect(text).toContain("FAIL  connects, then stops answering: the network path is one-way");
		expect(text).toContain("On the phone, turn Tailscale off and on.");
		expect(text).toContain(`FAIL  tailscale ping ${PHONE_IP} (iphone171, iOS): no reply`);
		expect(text).toContain("open Tailscale on the iPhone");
		expect(text).toContain("ok    answers on http://100.111.138.122:7717/v1/info");
		expect(text).toContain("ok    UDP works from this network");
		expect(text).toMatch(/2 check\(s\) failed\.$/);
		expect(report.devices[0]).toMatchObject({ lastIp: PHONE_IP, verdict: "one-way", ping: { result: "no-reply" } });
		expect(d.calls).toContainEqual(["ping", "-c", "1", "--timeout", "3s", PHONE_IP]);

		const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		expect(await doctor(true, deps({ hub: hubStatus() }))).toBe(2);
		const json = JSON.parse(String(write.mock.calls[0][0]));
		expect(json).toMatchObject({ fails: 2, hub: { pid: 1176, infoOk: true }, tailscale: { udp: true } });
	});

	it("says the phone has not reached a freshly started hub, and flags a relayed-only path (exit code 0)", async () => {
		const report = await runDoctor(
			deps({
				hub: hubStatus({ startedAt: at("2026-11-09T14:21:30.000Z"), version: "1.4.0-exo.15" }),
				ping: "pong from iphone171 (100.124.10.58) via DERP(mia) in 88ms\n",
			}),
		);
		const text = plain(formatDoctorReport(report));
		expect(report.fails).toBe(0);
		expect(text).toContain("..    the hub runs v1.4.0-exo.15, this phi is v1.4.0-exo.18");
		expect(text).toMatch(/\.\.\s+hasn't reached this computer since .* \(when the hub started\)/);
		expect(text).toContain("Tailscale on the phone is off or on another tailnet");
		expect(text).toContain(`ok    tailscale ping ${PHONE_IP} (iphone171, iOS): via DERP(mia) in 88 ms`);
		expect(text).toContain("allow inbound UDP 41641");
		expect(text).toMatch(/All checks passed\.$/);
		expect(report.devices[0].verdict).toBe("none");
	});

	it("works without a hub or Tailscale CLI: devices.json + the last run in hub.log, nothing run", async () => {
		const d = deps({ cli: undefined });
		const report = await runDoctor(d);
		const text = plain(formatDoctorReport(report));
		expect(text).toContain("FAIL  not running");
		expect(text).toContain("FAIL  Tailscale CLI not found");
		expect(text).toContain("FAIL  connects, then stops answering");
		expect(text).toContain(`tailscale ping ${PHONE_IP}: skipped`);
		expect(report.fails).toBe(3);
		expect(d.calls).toEqual([]);
	});

	it("flags a phone that is connected now but has never answered a keepalive", async () => {
		const now = "2026-11-09T16:00:00Z";
		const hub = hubStatus({
			devices: [{ ...phone, connected: true }],
			appConnections: [
				{
					conn: 9,
					deviceId: PHONE,
					name: "iPhone",
					remote: `${PHONE_IP}:5000`,
					local: "100.111.138.122:7717",
					connectedAt: at(now) - 70_000,
				},
			],
		});
		const report = await runDoctor(
			deps({ hub, now, ping: "pong from iphone171 (100.124.10.58) via 1.2.3.4:41641 in 9ms" }),
		);
		const text = plain(formatDoctorReport(report));
		expect(text).toContain("FAIL  connected 1m10s ago and has not answered one keepalive");
		expect(text).toContain("ok    tailscale ping 100.124.10.58 (iphone171, iOS): direct via 1.2.3.4:41641 in 9 ms");
		expect(report.fails).toBe(1);
	});
});
