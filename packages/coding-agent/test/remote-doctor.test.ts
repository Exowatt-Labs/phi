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
	findEndpointCollisions,
	formatDoctorReport,
	isPublicEndpoint,
	parseNetcheckUdp,
	parseNetmap,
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
	hubLogRecords,
	parseHubLog,
	refusedApps,
	runStartedAt,
} from "../src/remote/hub/hub-log.ts";
import type { CommandResult } from "../src/remote/hub/network.ts";
import type { DeviceInfo } from "../src/remote/protocol.ts";
import type { RelayConfig } from "../src/remote/relay/config.ts";
import type { RelayStatus } from "../src/remote/relay/service.ts";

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

describe("hub.log written while the disk was full", () => {
	// Real lines from the 2026-11-15 devbox hub.log: a record cut short by ENOSPC has no newline,
	// so the restarted hub's `listening on` line is glued onto it.
	const ENOSPC = readFileSync(join(FIXTURES, "hub-enospc.log"), "utf8");

	it("splits a record glued mid-line onto a cut-short one", () => {
		expect(
			hubLogRecords(
				"[2026-11-15T15:15:39.457Z] could not save devices.json: ENOSP[2026-11-15T15:15:45.019Z] hub a8ec3ca6d2f76b20 listening on 127.0.0.1:7717, 100.111.138.122:7717\nno stamp\n",
			),
		).toEqual([
			"[2026-11-15T15:15:39.457Z] could not save devices.json: ENOSP",
			"[2026-11-15T15:15:45.019Z] hub a8ec3ca6d2f76b20 listening on 127.0.0.1:7717, 100.111.138.122:7717",
		]);
	});

	it("finds the running hub's start line and its connections", () => {
		const runs = parseHubLog(ENOSPC);
		expect(runs.map((r) => r.startedAt && new Date(r.startedAt).toISOString())).toEqual([
			undefined,
			"2026-11-15T15:15:45.019Z",
		]);
		const run = runStartedAt(runs, at("2026-11-15T15:15:44.900Z"));
		expect(run).toBe(runs[1]);
		expect(run?.hubId).toBe("a8ec3ca6d2f76b20");
		expect(connectionOutcome(conn(runs[1], 3))).toBe("one-way");
		expect(conn(runs[0], 110).helloFailed).toBe("internal error: ENOSPC: no space left on device, write");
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

	it("parses advertised endpoints from status Addrs and debug netmap", () => {
		const withAddrs = JSON.parse(tailscaleStatus());
		withAddrs.Peer.k1.Addrs = ["174.48.78.101:41641"];
		expect(parseTailscaleStatus(JSON.stringify(withAddrs))?.peers[0].endpoints).toEqual(["174.48.78.101:41641"]);
		expect(parseTailscaleStatus(tailscaleStatus())?.peers[0].endpoints).toBeUndefined(); // Addrs null
		const parsed = parseNetmap(netmap());
		expect(parsed?.self).toMatchObject({ name: "devbox-farce", ips: ["100.111.138.122", "fd7a:115c:a1e0::1"] });
		expect(parsed?.peers[1]).toMatchObject({
			name: "iphone171",
			os: "iOS",
			online: true,
			ips: [PHONE_IP, "fd7a:115c:a1e0::1"],
		});
		expect(parseNetmap("Access denied")).toBeUndefined();
		expect(parseNetmap("{}")).toBeUndefined();
	});

	it("tells public endpoints from private, CGNAT and link-local ones", () => {
		for (const ep of ["174.48.78.101:41641", "13.222.170.121:41641", "[2600:382:55c0:4b8d::1]:41641"])
			expect(isPublicEndpoint(ep), ep).toBe(true);
		for (const ep of [
			"10.1.165.187:41641",
			"172.17.0.1:41641",
			"192.168.50.195:41641",
			"100.124.10.58:41641",
			"169.254.1.1:41641",
			"127.0.0.1:41641",
			"[fd7a:115c:a1e0::1]:41641",
			"[fe80::1]:41641",
		])
			expect(isPublicEndpoint(ep), ep).toBe(false);
	});

	it("finds public endpoints the phone shares with another online node", () => {
		const nodes = parseNetmap(netmap())?.peers ?? [];
		expect(findEndpointCollisions(PHONE_IP, nodes)).toEqual({
			endpoints: ["174.48.78.101:41641", "174.48.78.101:1072", "[2600:382:55c0:4b8d:12:1f21:6fcd:1380]:41641"],
			// Same-LAN 192.168.x endpoints and the offline old-laptop's 174.48.78.101:1072 do not count.
			collisions: [{ endpoint: "174.48.78.101:41641", peers: ["tvbox (linux)"] }],
		});
		expect(findEndpointCollisions("100.1.2.3", nodes)).toBeUndefined();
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
		version: "1.4.0-exo.52",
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

/** `tailscale debug netmap` trimmed from the 2026-11-15 devbox one: iphone171 and tvbox share a NAT. */
function netmap(
	tvboxEndpoints = ["174.48.78.101:41643", "174.48.78.101:41641", "172.17.0.1:41641", "192.168.50.195:41641"],
) {
	const node = (name: string, ip: string, os: string, endpoints: string[], online = true) => ({
		Name: `${name}.tailb0ea37.ts.net.`,
		ComputedName: name,
		Addresses: [`${ip}/32`, "fd7a:115c:a1e0::1/128"],
		Endpoints: endpoints,
		Online: online,
		Hostinfo: { OS: os },
	});
	return JSON.stringify({
		SelfNode: node("devbox-farce", "100.111.138.122", "linux", ["13.222.170.121:41641", "172.21.20.54:41641"]),
		Peers: [
			node("tvbox", "100.121.30.28", "linux", tvboxEndpoints),
			node("iphone171", PHONE_IP, "iOS", [
				"174.48.78.101:41641",
				"174.48.78.101:1072",
				"10.1.165.187:41641",
				"192.168.50.186:41641",
				"[2600:382:55c0:4b8d:12:1f21:6fcd:1380]:41641",
			]),
			node("mac-mini", "100.112.175.26", "macOS", ["174.48.78.101:59955", "192.168.50.192:41641"]),
			node("old-laptop", "100.72.121.87", "macOS", ["174.48.78.101:1072"], false),
		],
	});
}

const NETMAP_DENIED =
	"Access denied: debug access denied: \n\nUse 'sudo tailscale debug netmap'.\nTo not require root, use 'sudo tailscale set --operator=$USER' once.\n";

function deps(
	options: {
		hub?: HubStatus;
		ping?: string;
		cli?: string;
		now?: string;
		/** stdout of `tailscale debug netmap`; "denied" for the unprivileged Linux refusal. */
		netmap?: string;
		/** stdout of `sudo -n tailscale debug netmap`; undefined = sudo wants a password. */
		sudoNetmap?: string;
		log?: string;
	} = {},
): DoctorDeps & {
	calls: string[][];
} {
	const calls: string[][] = [];
	return {
		calls,
		cliVersion: "1.4.0-exo.40",
		now: at(options.now ?? "2026-11-09T16:00:00Z"),
		probeHub: async () => options.hub,
		storedDevices: () => [phone],
		readHubLog: () => options.log ?? LOG,
		tailscaleCli: async () => ("cli" in options ? options.cli : "tailscale"),
		platform: "linux",
		run: async (bin, args) => {
			if (bin === "sudo") {
				calls.push([bin, ...args]);
				return options.sudoNetmap ? result(options.sudoNetmap) : result("", "sudo: a password is required\n", 1);
			}
			calls.push(args);
			if (args[0] === "debug" && options.netmap === "denied") return result("", NETMAP_DENIED, 1);
			if (args[0] === "debug" && options.netmap) return result(options.netmap);
			if (args[0] === "status") return result(tailscaleStatus());
			if (args[0] === "netcheck") return result('{"UDP":true}');
			if (args[0] === "ping")
				return result(options.ping ?? "", options.ping ? "" : "no reply\n", options.ping ? 0 : 1);
			return result("", "unexpected", 1);
		},
		getJson: async () => ({ hubId: "a8ec3ca6d2f76b20", hubVersion: "1.4.0-exo.40" }),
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
		expect(text).toContain("The phone's Tailscale is not delivering traffic to it.");
		expect(text).toContain("`tailscale ping iphone171` from another machine");
		expect(text).toContain("Update the Tailscale iOS app");
		expect(text).toContain("iCloud Private Relay / Limit IP Address Tracking");
		expect(text).toContain("restart the phone");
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
		expect(text).toContain("..    the hub runs v1.4.0-exo.15, this phi is v1.4.0-exo.40");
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

	it("flags two devices behind one NAT advertising the phone's public endpoint (exit code 3)", async () => {
		const d = deps({ hub: hubStatus(), netmap: netmap() });
		const report = await runDoctor(d);
		const text = plain(formatDoctorReport(report));
		expect(report.fails).toBe(3);
		expect(text).toContain(
			"FAIL  iphone171 and tvbox (linux) both advertise the public endpoint 174.48.78.101:41641 (`tailscale debug netmap`)",
		);
		expect(text).toContain("use Tailscale's default UDP port 41641");
		expect(text).toContain("can flip to tvbox");
		expect(text).toContain("Fix it even if it is not the only cause of drops");
		expect(text).toContain('move tvbox off port 41641: on Linux set PORT="0"');
		expect(text).toContain("/etc/default/tailscaled");
		expect(text).toContain('"randomizeClientPort": true');
		// The one-way advice names the collision as a possible cause, not the cause.
		expect(text).toContain(
			"Possible cause: tvbox (linux) advertises the phone's public endpoint 174.48.78.101:41641 too (endpoint check below); fix that first. If it still drops: The phone's Tailscale is not delivering traffic to it.",
		);
		expect(text).not.toContain("Likely cause");
		expect(d.calls).toContainEqual(["debug", "netmap"]);
		expect(report.devices[0].endpoints).toEqual({
			result: "collision",
			source: "netmap",
			endpoints: ["174.48.78.101:41641", "174.48.78.101:1072", "[2600:382:55c0:4b8d:12:1f21:6fcd:1380]:41641"],
			collisions: [{ endpoint: "174.48.78.101:41641", peers: ["tvbox (linux)"] }],
		});

		const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		expect(await doctor(true, deps({ hub: hubStatus(), netmap: netmap() }))).toBe(3);
		const json = JSON.parse(String(write.mock.calls[0][0]));
		expect(json.devices[0].endpoints).toMatchObject({ result: "collision", source: "netmap" });
	});

	it("says no device shares the endpoint once the other one moved off 41641", async () => {
		const report = await runDoctor(
			deps({ hub: hubStatus(), netmap: netmap(["174.48.78.101:1069", "192.168.50.195:39441"]) }),
		);
		const text = plain(formatDoctorReport(report));
		expect(report.fails).toBe(2);
		expect(text).toContain(
			"ok    no other device advertises the phone's public endpoints 174.48.78.101:41641, 174.48.78.101:1072",
		);
		expect(text).toContain(
			"No other device shares the phone's public endpoint. The phone's Tailscale is not delivering traffic to it. Check whether it fails from other devices too (`tailscale ping iphone171` from another machine).",
		);
		expect(text).toContain("Update the Tailscale iOS app");
		expect(text).not.toContain("Possible cause");
		expect(report.devices[0].endpoints?.result).toBe("ok");
	});

	it("reads the netmap with sudo -n on Linux when unprivileged access is denied", async () => {
		const d = deps({ hub: hubStatus(), netmap: "denied", sudoNetmap: netmap() });
		const report = await runDoctor(d);
		const text = plain(formatDoctorReport(report));
		expect(d.calls).toContainEqual(["sudo", "-n", "tailscale", "debug", "netmap"]);
		expect(text).toContain("174.48.78.101:41641 (`sudo -n tailscale debug netmap`)");
		expect(report.devices[0].endpoints).toMatchObject({ result: "collision", source: "sudo netmap" });
		expect(report.fails).toBe(3);
	});

	it("skips the endpoint check without failing when neither the netmap nor sudo -n is allowed", async () => {
		const report = await runDoctor(deps({ hub: hubStatus(), netmap: "denied" }));
		const text = plain(formatDoctorReport(report));
		expect(report.fails).toBe(2);
		expect(text).toMatch(/\.\.\s+endpoint check skipped: `tailscale debug netmap` needs root here/);
		expect(text).toContain("sudo tailscale set --operator=$USER");
		expect(text).toContain("The phone's Tailscale is not delivering traffic to it.");
		expect(text).toContain("Another device behind the phone's NAT on UDP 41641 can also cause this");
		expect(text).toContain("(endpoint check skipped:");
		expect(report.devices[0].endpoints).toMatchObject({ result: "skipped" });
	});

	it("uses status Addrs when they list the phone, without running debug netmap", async () => {
		const status = JSON.parse(tailscaleStatus());
		status.Peer.k1.Addrs = ["174.48.78.101:41641"];
		status.Peer.k2 = {
			DNSName: "tvbox.tailb0ea37.ts.net.",
			OS: "linux",
			Online: true,
			TailscaleIPs: ["100.121.30.28"],
			Addrs: ["174.48.78.101:41641"],
		};
		const d = deps({ hub: hubStatus() });
		const run = d.run;
		d.run = (bin, args, ms) =>
			args[0] === "status" ? Promise.resolve(result(JSON.stringify(status))) : run(bin, args, ms);
		const report = await runDoctor(d);
		expect(d.calls.some((c) => c[0] === "debug")).toBe(false);
		expect(report.devices[0].endpoints).toMatchObject({
			result: "collision",
			source: "status",
			collisions: [{ endpoint: "174.48.78.101:41641", peers: ["tvbox (linux)"] }],
		});
	});

	it("finds the running hub's run in a hub.log whose start line was glued onto an ENOSPC-truncated line", async () => {
		const log = readFileSync(join(FIXTURES, "hub-enospc.log"), "utf8");
		const report = await runDoctor(
			deps({ hub: hubStatus({ startedAt: at("2026-11-15T15:15:44.900Z") }), log, now: "2026-11-15T23:00:00Z" }),
		);
		const text = plain(formatDoctorReport(report));
		expect(text).not.toContain("has no lines from the running hub");
		expect(text).toContain("FAIL  connects, then stops answering: the network path is one-way");
		expect(report.devices[0].recent[0]).toMatchObject({ conn: 3, outcome: "one-way" });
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

describe("Heliograph relay", () => {
	const relayStatus = (overrides: Partial<RelayStatus> = {}): RelayStatus => ({
		enabled: true,
		person: "farce",
		personSource: "git",
		urls: ["https://dzbluqxk09mfh.cloudfront.net", "https://d6dm1uovok59t.cloudfront.net"],
		urlsPinned: false,
		hubKey: "A".repeat(43),
		links: [
			{
				id: 1,
				url: "https://dzbluqxk09mfh.cloudfront.net",
				node: "i-0abc",
				state: "welcomed",
				openedAt: at("2026-11-09T15:00:00Z"),
				welcomedAt: at("2026-11-09T15:00:00Z"),
				lastHbAt: at("2026-11-09T15:59:50Z"),
			},
		],
		nodes: ["i-0abc"],
		missing: [],
		streams: 0,
		mail: { received: 2, delivered: 1, rejected: 1, duplicates: 0, inProgress: 0, seen: 2 },
		...overrides,
	});
	const config = { phoneKey: "B".repeat(43) } as RelayConfig;

	it("reports links, coverage, mail and a round trip through the relay", async () => {
		const selfTests: unknown[] = [];
		const report = await runDoctor({
			...deps({ hub: hubStatus({ relay: relayStatus() }) }),
			readRelayConfig: () => config,
			relaySelfTest: async (options) => {
				selfTests.push(options);
				return { ok: true, ms: 84 };
			},
		});
		const text = plain(formatDoctorReport(report));
		expect(text).toContain("ok    on for farce (git) via https://dzbluqxk09mfh.cloudfront.net");
		expect(text).toContain("ok    linked to 1 relay node");
		expect(text).toContain("ok    every live relay node covered (1)");
		expect(text).toContain("mail since the hub started: 1 delivered, 1 rejected");
		expect(text).toContain("ok    round trip through https://dzbluqxk09mfh.cloudfront.net to this hub in 84 ms");
		expect(selfTests).toEqual([
			{
				url: "https://dzbluqxk09mfh.cloudfront.net",
				hubId: "a8ec3ca6d2f76b20",
				phoneKey: config.phoneKey,
				hubKey: "A".repeat(43),
			},
		]);
		expect(report.relay?.selfTest).toMatchObject({ ok: true, ms: 84 });
	});

	it("fails with the last error and a fix when there is no link, and names uncovered nodes", async () => {
		const noLink = await runDoctor({
			...deps({
				hub: hubStatus({
					relay: relayStatus({
						links: [],
						lastError: { at: at("2026-11-09T15:59:00Z"), message: "link attempt to https://x failed (1006)" },
					}),
				}),
			}),
			readRelayConfig: () => config,
			relaySelfTest: async () => ({ ok: true }),
		});
		const text = plain(formatDoctorReport(noLink));
		expect(text).toContain("FAIL  no link to the relay: link attempt to https://x failed (1006)");
		expect(text).toContain("curl https://dzbluqxk09mfh.cloudfront.net/healthz");
		expect(noLink.relay?.selfTest).toBeUndefined();

		const partial = await runDoctor({
			...deps({ hub: hubStatus({ relay: relayStatus({ nodes: ["i-0abc", "i-0def"], missing: ["i-0def"] }) }) }),
			readRelayConfig: () => config,
			relaySelfTest: async () => ({ ok: false, error: "the relay does not see this hub (no live link)" }),
		});
		const partialText = plain(formatDoctorReport(partial));
		expect(partialText).toContain("FAIL  no link yet to 1 of 2 live relay nodes (i-0def)");
		expect(partialText).toContain("FAIL  round trip through https://dzbluqxk09mfh.cloudfront.net failed");
	});

	it("explains a relay turned off, and an older hub without one", async () => {
		const off = plain(
			formatDoctorReport(
				await runDoctor(deps({ hub: hubStatus({ relay: relayStatus({ enabled: false, disabledBy: "env" }) }) })),
			),
		);
		expect(off).toContain("..    off (PHI_REMOTE_RELAY=0 in the hub's environment)");
		const old = plain(formatDoctorReport(await runDoctor(deps({ hub: hubStatus() }))));
		expect(old).toContain("has no Heliograph relay");
	});

	it("parses `via relay` connections in hub.log apart from Tailscale ones", () => {
		const log = [
			"[2026-11-17T10:00:00.000Z] hub abc listening on 127.0.0.1:7717",
			"[2026-11-17T10:00:01.000Z] app #1 connected via relay i-0abc from 203.0.113.7",
			'[2026-11-17T10:00:01.050Z] app #1 hello ok: dev_1 "iPhone", app 0.2.0 (1), protocol 1, welcome in 40ms, via relay i-0abc',
			'[2026-11-17T10:05:00.000Z] app #1 closed by client: dev_1 "iPhone", code 1000, after 5m00s',
			"[2026-11-17T10:06:00.000Z] app #2 connected via relay i-0abc",
			"[2026-11-17T10:06:00.100Z] app #2 hello failed via relay i-0abc: unknown device token, close 4401, after 100ms",
			"[2026-11-17T10:07:00.000Z] app #3 connected from 100.124.10.58:5000 on 100.81.216.52:7717",
			'[2026-11-17T10:07:00.050Z] app #3 hello ok: dev_1 "iPhone", app 0.2.0 (1), protocol 1, welcome in 40ms',
		].join("\n");
		const [run] = parseHubLog(log);
		expect(conn(run, 1)).toMatchObject({ relayNode: "i-0abc", helloOk: true, closedBy: "client" });
		expect(conn(run, 1).ip).toBeUndefined();
		expect(conn(run, 2)).toMatchObject({ relayNode: "i-0abc", helloFailed: "unknown device token" });
		const history = deviceHistory([run], "dev_1", run);
		expect(history.last?.conn).toBe(3);
		expect(history.lastRelay?.conn).toBe(1);
		// Refused relay apps have no Tailscale IP to group by.
		expect(refusedApps(run)).toEqual([]);
	});
});
