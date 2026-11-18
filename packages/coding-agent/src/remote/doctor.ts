/**
 * `phi remote doctor [--json]`: read-only checks of the hub, the Heliograph relay (links, nodes,
 * a handshake-only round trip), Tailscale on this computer and each paired phone's recent
 * connections (from hub.log), each with a plain-English next step. Talks to
 * the hub only through `status` (so it works against an older running hub), reads files, and runs
 * the Tailscale CLI with hard timeouts (`debug netmap` via `sudo -n` on Linux when it needs root;
 * never prompts). Starts, stops and changes nothing.
 *
 * Parsing and judging (`runDoctor`, `formatDoctorReport`) are separated from I/O (`DoctorDeps`)
 * so tests can stub the hub and Tailscale.
 */

import { readFileSync } from "node:fs";
import { get } from "node:http";
import chalk from "chalk";
import { VERSION } from "../config.ts";
import { formatDuration, relativeTime } from "./hub/conn-log.ts";
import { offlineDeviceInfos } from "./hub/devices.ts";
import type { HubStatus } from "./hub/frames.ts";
import { probeHub } from "./hub/hub.ts";
import {
	type ConnectionOutcome,
	describeConnection,
	deviceHistory,
	deviceVerdict,
	type HubRun,
	hostOf,
	parseHubLog,
	refusedApps,
	runStartedAt,
} from "./hub/hub-log.ts";
import { type CommandResult, findTailscaleCli, isTailscaleIPv4, runCommand, tailscaleIPv4s } from "./hub/network.ts";
import { hubLogPath } from "./paths.ts";
import type { DeviceInfo } from "./protocol.ts";
import { type RelayConfig, readRelayConfig, relayDisabledByEnv } from "./relay/config.ts";
import { isPlaceholderRelayUrl } from "./relay/defaults.ts";
import { type RelaySelfTestResult, relaySelfTest } from "./relay/selftest.ts";
import type { RelayStatus } from "./relay/service.ts";

export type CheckLevel = "ok" | "fail" | "info";

export interface DoctorCheck {
	level: CheckLevel;
	text: string;
	/** The next step, in plain English. */
	hint?: string;
	/** Supporting lines (recent connections). */
	details?: string[];
}

export interface DoctorSection {
	title: string;
	checks: DoctorCheck[];
}

export interface PingResult {
	result: "direct" | "relay" | "no-reply" | "error" | "skipped";
	/** Endpoint (`1.2.3.4:41641`) or relay (`DERP(nyc)`). */
	via?: string;
	ms?: number;
	message?: string;
}

export interface DoctorDevice {
	id: string;
	name: string;
	connected: boolean;
	lastSeenAt?: number;
	lastIp?: string;
	/** Verdict over the recent connections in this hub run; `none` when the phone has not connected in it. */
	verdict?: ConnectionOutcome | "none";
	recent: { conn: number; at: number; ip?: string; outcome: ConnectionOutcome; text: string }[];
	ping?: PingResult;
	/** Whether another device advertises one of the phone's public endpoints. */
	endpoints?: EndpointCheck;
}

/**
 * Two devices behind one NAT that both use Tailscale's default UDP port 41641 can advertise the
 * same public `ip:port`; the router gives it to whichever mapped it last, so traffic to the phone
 * can go to the other device.
 */
export interface EndpointCheck {
	result: "ok" | "collision" | "skipped";
	/** Where the endpoints came from: `tailscale status --json` (`Addrs`) or `tailscale debug netmap`. */
	source?: "status" | "netmap" | "sudo netmap";
	/** The phone's advertised public endpoints. */
	endpoints?: string[];
	/** Public endpoints of the phone that other online devices advertise too. */
	collisions?: { endpoint: string; peers: string[] }[];
	/** Why the check was skipped. */
	message?: string;
}

export interface DoctorReport {
	fails: number;
	cliVersion: string;
	sections: DoctorSection[];
	hub?: {
		pid: number;
		version: string;
		hubId: string;
		name: string;
		port: number;
		binds: string[];
		startedAt: number;
		infoUrl?: string;
		infoOk?: boolean;
	};
	tailscale: { cli?: string; backendState?: string; ip?: string; dnsName?: string; udp?: boolean };
	/** Heliograph, as the hub reports it (plus the round trip, when it ran). */
	relay?: { status?: RelayStatus; selfTest?: RelaySelfTestResult & { url: string } };
	devices: DoctorDevice[];
}

/** Everything the doctor reads or runs; stubbed in tests. */
export interface DoctorDeps {
	cliVersion: string;
	now: number;
	probeHub(): Promise<HubStatus | undefined>;
	/** devices.json, used when no hub answers. */
	storedDevices(): DeviceInfo[];
	/** hub.log.1 followed by hub.log ("" when missing). */
	readHubLog(): string;
	/** Path or name of the Tailscale CLI, or undefined when there is none. */
	tailscaleCli(): Promise<string | undefined>;
	run(bin: string, args: string[], timeoutMs: number): Promise<CommandResult>;
	/** `process.platform`; on Linux `tailscale debug netmap` may need root (tried with `sudo -n`). */
	platform?: NodeJS.Platform;
	/** GET a URL and parse JSON; throws on any failure. */
	getJson(url: string, timeoutMs: number): Promise<unknown>;
	/** relay.json (its phone key is needed for the round trip); undefined when missing. */
	readRelayConfig?(): RelayConfig | undefined;
	/** A phone stream through the relay to this hub, handshake only. Omitted: no round trip. */
	relaySelfTest?(options: {
		url: string;
		hubId: string;
		phoneKey: string;
		hubKey: string;
	}): Promise<RelaySelfTestResult>;
	/** Environment of this process (`PHI_REMOTE_RELAY`). */
	env?: NodeJS.ProcessEnv;
}

// ---------------------------------------------------------------------------------------------
// Tailscale output parsing
// ---------------------------------------------------------------------------------------------

export interface TailscalePeer {
	name: string;
	os?: string;
	online?: boolean;
	ips: string[];
	/** Advertised UDP endpoints (`ip:port`), when the source has them. */
	endpoints?: string[];
}

export interface TailscaleState {
	backendState?: string;
	ip?: string;
	dnsName?: string;
	peers: TailscalePeer[];
}

interface RawNode {
	HostName?: string;
	DNSName?: string;
	OS?: string;
	Online?: boolean;
	TailscaleIPs?: string[];
	Addrs?: string[] | null;
}

/** `tailscale status --json` → state, this machine's 100.x address, peers. */
export function parseTailscaleStatus(json: string): TailscaleState | undefined {
	try {
		const status = JSON.parse(json) as { BackendState?: string; Self?: RawNode; Peer?: Record<string, RawNode> };
		const name = (node: RawNode) => node.DNSName?.split(".")[0] || node.HostName || "?";
		return {
			backendState: status.BackendState,
			ip: status.Self?.TailscaleIPs?.find(isTailscaleIPv4),
			dnsName: status.Self?.DNSName?.replace(/\.$/, "") || undefined,
			peers: Object.values(status.Peer ?? {}).map((peer) => ({
				name: name(peer),
				os: peer.OS || undefined,
				online: peer.Online,
				ips: peer.TailscaleIPs ?? [],
				...(peer.Addrs?.length ? { endpoints: peer.Addrs } : {}),
			})),
		};
	} catch {
		return undefined;
	}
}

interface RawNetmapNode {
	Name?: string;
	ComputedName?: string;
	Addresses?: string[];
	Endpoints?: string[] | null;
	Online?: boolean;
	Hostinfo?: { OS?: string; Hostname?: string };
}

/** `tailscale debug netmap` → this computer (`self`) and its peers with their advertised endpoints. */
export function parseNetmap(json: string): { self?: TailscalePeer; peers: TailscalePeer[] } | undefined {
	try {
		const netmap = JSON.parse(json) as { SelfNode?: RawNetmapNode; Peers?: RawNetmapNode[] | null };
		if (!netmap || typeof netmap !== "object" || !("Peers" in netmap || "SelfNode" in netmap)) return undefined;
		const node = (n: RawNetmapNode): TailscalePeer => ({
			name: n.ComputedName || n.Name?.split(".")[0] || n.Hostinfo?.Hostname || "?",
			os: n.Hostinfo?.OS || undefined,
			online: n.Online,
			ips: (n.Addresses ?? []).map((a) => a.replace(/\/\d+$/, "")),
			endpoints: n.Endpoints ?? [],
		});
		return {
			self: netmap.SelfNode ? node(netmap.SelfNode) : undefined,
			peers: (netmap.Peers ?? []).map(node),
		};
	} catch {
		return undefined;
	}
}

/** An endpoint on the public internet (not RFC 1918, CGNAT/Tailscale, loopback, link-local or ULA). */
export function isPublicEndpoint(endpoint: string): boolean {
	const host = hostOf(endpoint).toLowerCase();
	if (host.includes(":")) return !/^(fc|fd|fe[89ab]|::1$|::$)/.test(host);
	const octets = host.split(".").map(Number);
	if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return false;
	const [a, b] = octets;
	return !(
		a === 0 ||
		a === 10 ||
		a === 127 ||
		a >= 224 ||
		(a === 100 && b >= 64 && b < 128) ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b < 32) ||
		(a === 192 && b === 168)
	);
}

/**
 * The phone's (node with `phoneIp`) public endpoints that another online node advertises too.
 * Undefined when the phone is not among `nodes`.
 */
export function findEndpointCollisions(
	phoneIp: string,
	nodes: readonly TailscalePeer[],
): { endpoints: string[]; collisions: { endpoint: string; peers: string[] }[] } | undefined {
	const phone = nodes.find((n) => n.ips.includes(phoneIp));
	if (!phone) return undefined;
	const endpoints = (phone.endpoints ?? []).filter(isPublicEndpoint);
	const others = nodes.filter((n) => n !== phone && n.online !== false);
	const collisions = endpoints
		.map((endpoint) => ({
			endpoint,
			peers: others
				.filter((n) => n.endpoints?.includes(endpoint))
				.map((n) => `${n.name}${n.os ? ` (${n.os})` : ""}`),
		}))
		.filter((c) => c.peers.length > 0);
	return { endpoints, collisions };
}

/** `UDP` from `tailscale netcheck --format=json` (stdout may carry log lines before the JSON). */
export function parseNetcheckUdp(stdout: string): boolean | undefined {
	const start = stdout.indexOf("{");
	if (start < 0) return undefined;
	try {
		const udp = (JSON.parse(stdout.slice(start)) as { UDP?: unknown }).UDP;
		return typeof udp === "boolean" ? udp : undefined;
	} catch {
		return undefined;
	}
}

/** `tailscale ping -c 1` output: `pong from x (100.x) via DERP(nyc) in 50ms` / `via 1.2.3.4:41641` / `no reply`. */
export function parsePing(result: CommandResult): PingResult {
	const text = `${result.stdout}\n${result.stderr}`;
	const pong = /pong from .* via (\S+) in ([\d.]+)ms/.exec(text);
	if (pong) {
		const relayed = /^(DERP\(|peer-relay)/i.test(pong[1]);
		return { result: relayed ? "relay" : "direct", via: pong[1], ms: Number(pong[2]) };
	}
	if (result.timedOut || /no reply|timed out/i.test(text)) return { result: "no-reply" };
	const message = text
		.split("\n")
		.map((l) => l.trim())
		.find(Boolean);
	return { result: "error", message: message ?? `exit ${result.code}` };
}

// ---------------------------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------------------------

const TIMEOUT = { status: 3000, netcheck: 8000, ping: 6000, info: 3000, netmap: 6000 };
const MAX_PINGS = 5;
/** A connected app with no pong this long after connecting is not hearing the hub. */
const NO_PONG_MS = 45_000;

const HINT = {
	phoneNotDelivering: (phone: string) =>
		`The phone's Tailscale is not delivering traffic to it. Check whether it fails from other devices too (\`tailscale ping ${phone}\` from another machine). Update the Tailscale iOS app, turn off any other VPN and iCloud Private Relay / Limit IP Address Tracking for that Wi-Fi, and restart the phone.`,
	collision: (other: string, endpoint: string) =>
		`Both are behind the same NAT and use Tailscale's default UDP port 41641, so both advertise ${endpoint}; the router gives that port to whichever device used it last, so this computer's direct path to the phone can flip to ${other}. Fix it even if it is not the only cause of drops: move ${other} off port 41641: on Linux set PORT="0" (or another port) in /etc/default/tailscaled and run \`sudo systemctl restart tailscaled\`; or for the whole tailnet add \`"randomizeClientPort": true\` to the tailnet policy file.`,
	noReply:
		"The phone's Tailscale isn't passing traffic: open Tailscale on the iPhone, make sure it's on, turn it off and on.",
	relayCollision: "Relayed: the phone's direct endpoint is shared with another device (endpoint check below).",
	noDirect:
		"No direct path: if this computer is a cloud VM, allow inbound UDP 41641 (Tailscale) in its firewall/security group.",
	notSince:
		"Tailscale on the phone is off or on another tailnet, or this computer was asleep or stopped. Open Tailscale on the phone, then the phi app.",
	rePair:
		"That phone's pairing with this computer is gone (revoked, or paired with another hub): in the phi app remove this computer, then pair again with `phi remote pair`.",
};

function when(ms: number): string {
	return new Date(ms).toLocaleString([], {
		month: "short",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
		hour12: false,
	});
}

/** The hub's Tailscale `ip:port` to probe, if it listens on one. */
function hubTailscaleAddress(hub: HubStatus, selfIp: string | undefined): string | undefined {
	const bound = hub.binds.find(isTailscaleIPv4);
	if (bound) return bound;
	if (hub.binds.includes("0.0.0.0")) return selfIp ?? tailscaleIPv4s()[0];
	return undefined;
}

const SOURCE_LABEL: Record<NonNullable<EndpointCheck["source"]>, string> = {
	status: "`tailscale status`",
	netmap: "`tailscale debug netmap`",
	"sudo netmap": "`sudo -n tailscale debug netmap`",
};

type EndpointNodes = { source: NonNullable<EndpointCheck["source"]>; nodes: TailscalePeer[] } | { skipped: string };

/**
 * Advertised endpoints of every node: from `tailscale status --json` when it lists them (`Addrs`,
 * usually null), else `tailscale debug netmap`, which on Linux needs root or the Tailscale operator:
 * then `sudo -n` (never prompts), else skipped.
 */
async function endpointNodes(
	deps: DoctorDeps,
	cli: string,
	ts: TailscaleState,
	selfName: string,
	phoneIps: readonly string[],
): Promise<EndpointNodes> {
	const phones = ts.peers.filter((p) => phoneIps.some((ip) => p.ips.includes(ip)));
	if (phones.length > 0 && phones.every((p) => p.endpoints?.length)) return { source: "status", nodes: ts.peers };
	const parse = (run: CommandResult) => (run.code === 0 ? parseNetmap(run.stdout) : undefined);
	const nodesOf = (netmap: NonNullable<ReturnType<typeof parseNetmap>>) => [
		...netmap.peers,
		...(netmap.self ? [{ ...netmap.self, name: `${selfName} (this computer)`, os: undefined }] : []),
	];
	const run = await deps.run(cli, ["debug", "netmap"], TIMEOUT.netmap);
	const netmap = parse(run);
	if (netmap) return { source: "netmap", nodes: nodesOf(netmap) };
	const firstLine = (r: CommandResult) =>
		r.timedOut
			? `no answer in ${TIMEOUT.netmap / 1000} s`
			: (`${r.stderr}\n${r.stdout}`
					.split("\n")
					.map((l) => l.trim())
					.find(Boolean) ?? `exit ${r.code}`);
	const denied = /access denied|permission denied|sudo/i.test(run.stderr);
	if (denied && (deps.platform ?? process.platform) === "linux") {
		const sudo = await deps.run("sudo", ["-n", cli, "debug", "netmap"], TIMEOUT.netmap);
		const rooted = parse(sudo);
		if (rooted) return { source: "sudo netmap", nodes: nodesOf(rooted) };
		return {
			skipped:
				"`tailscale debug netmap` needs root here and `sudo -n` was refused; `sudo tailscale set --operator=$USER` once lets the doctor read it",
		};
	}
	return {
		skipped: denied
			? "`tailscale debug netmap` was refused; `sudo tailscale set --operator=$USER` once lets the doctor read it"
			: `\`tailscale debug netmap\` failed: ${firstLine(run)}`,
	};
}

/** The one-way hint, with what the endpoint check found. */
function oneWayHint(check: EndpointCheck | undefined, phone: string): string {
	if (check?.result === "collision") {
		const [first] = check.collisions ?? [];
		return `Possible cause: ${first.peers.join(", ")} advertises the phone's public endpoint ${first.endpoint} too (endpoint check below); fix that first. If it still drops: ${HINT.phoneNotDelivering(phone)}`;
	}
	if (check?.result === "ok")
		return `No other device shares the phone's public endpoint. ${HINT.phoneNotDelivering(phone)}`;
	return `${HINT.phoneNotDelivering(phone)} Another device behind the phone's NAT on UDP 41641 can also cause this${check?.message ? ` (endpoint check skipped: ${check.message})` : ""}.`;
}

export async function runDoctor(deps: DoctorDeps): Promise<DoctorReport> {
	const { now } = deps;
	const [hub, cli] = await Promise.all([deps.probeHub(), deps.tailscaleCli()]);
	const statusRun = cli ? await deps.run(cli, ["status", "--json"], TIMEOUT.status) : undefined;
	const ts = statusRun ? parseTailscaleStatus(statusRun.stdout) : undefined;
	const tsRunning = ts?.backendState === "Running";

	const devices = hub?.devices ?? deps.storedDevices();
	const runs = parseHubLog(deps.readHubLog());
	const run: HubRun | undefined = hub ? runStartedAt(runs, hub.startedAt) : runs.at(-1);
	const histories = devices.map((d) => deviceHistory(runs, d.id, run));
	const pingIps = [...new Set(histories.map((h) => h.last?.ip).filter((ip): ip is string => !!ip))].slice(
		0,
		MAX_PINGS,
	);
	const peerOf = (ip: string) => ts?.peers.find((p) => p.ips.includes(ip));

	const tsAddress = hub ? hubTailscaleAddress(hub, ts?.ip) : undefined;
	const infoUrl = hub && tsAddress ? `http://${tsAddress}:${hub.port}/v1/info` : undefined;
	const selfName = ts?.dnsName?.split(".")[0] || hub?.name || "this computer";
	const [info, netcheck, pings, nodes] = await Promise.all([
		infoUrl
			? deps.getJson(infoUrl, TIMEOUT.info).then(
					(body) => ({ body, error: undefined }),
					(error: unknown) => ({ body: undefined, error: error instanceof Error ? error.message : String(error) }),
				)
			: undefined,
		cli && tsRunning ? deps.run(cli, ["netcheck", "--format=json"], TIMEOUT.netcheck) : undefined,
		Promise.all(
			pingIps.map(async (ip): Promise<[string, PingResult]> => {
				if (!cli || !tsRunning) return [ip, { result: "skipped", message: "Tailscale is not running here" }];
				if (!peerOf(ip)) return [ip, { result: "skipped", message: "not a peer in this tailnet" }];
				const result = await deps.run(cli, ["ping", "-c", "1", "--timeout", "3s", ip], TIMEOUT.ping);
				return [ip, parsePing(result)];
			}),
		),
		cli && ts && tsRunning && pingIps.some((ip) => peerOf(ip))
			? endpointNodes(deps, cli, ts, selfName, pingIps)
			: undefined,
	]);
	const pingByIp = new Map(pings);
	const endpointCheck = (ip: string | undefined): EndpointCheck | undefined => {
		if (!ip || !nodes || !peerOf(ip)) return undefined;
		if ("skipped" in nodes) return { result: "skipped", message: nodes.skipped };
		const found = findEndpointCollisions(ip, nodes.nodes);
		if (!found) return { result: "skipped", source: nodes.source, message: `${ip} is not in the ${nodes.source}` };
		return {
			result: found.collisions.length > 0 ? "collision" : "ok",
			source: nodes.source,
			endpoints: found.endpoints,
			collisions: found.collisions,
		};
	};

	const sections: DoctorSection[] = [];
	const report: DoctorReport = {
		fails: 0,
		cliVersion: deps.cliVersion,
		sections,
		tailscale: { cli, backendState: ts?.backendState, ip: ts?.ip, dnsName: ts?.dnsName },
		devices: [],
	};

	// 1. Hub
	const hubChecks: DoctorCheck[] = [];
	sections.push({ title: "hub", checks: hubChecks });
	if (!hub) {
		hubChecks.push({
			level: "fail",
			text: "not running",
			hint: "Start it with `phi remote start`, or `phi remote install` to run it at login.",
		});
	} else {
		report.hub = {
			pid: hub.pid,
			version: hub.version,
			hubId: hub.hubId,
			name: hub.name,
			port: hub.port,
			binds: hub.binds,
			startedAt: hub.startedAt,
			infoUrl,
		};
		hubChecks.push({
			level: "ok",
			text: `running: pid ${hub.pid}, v${hub.version}, hub ${hub.hubId} on ${hub.name}, up ${formatDuration(now - hub.startedAt)}`,
		});
		if (hub.version !== deps.cliVersion) {
			hubChecks.push({
				level: "info",
				text: `the hub runs v${hub.version}, this phi is v${deps.cliVersion}`,
				hint: "Not a problem by itself; the hub picks up the new version when it restarts.",
			});
		}
		if (!tsAddress) {
			hubChecks.push({
				level: "fail",
				text: `not listening on a Tailscale address (listening on ${hub.binds.join(", ") || "nothing"})`,
				hint: tsRunning
					? "The hub adds the Tailscale address within 30 s of Tailscale coming up; if it stays missing, restart the hub (`phi remote stop`, then `phi remote start`)."
					: "Start Tailscale on this computer; the hub adds its address within 30 s.",
			});
		} else {
			hubChecks.push({ level: "ok", text: `listening on Tailscale ${tsAddress}:${hub.port}` });
		}
		if (info && infoUrl) {
			const answeredId = (info.body as { hubId?: unknown } | undefined)?.hubId;
			report.hub.infoOk = !info.error && answeredId === hub.hubId;
			if (info.error) {
				hubChecks.push({
					level: "fail",
					text: `no answer on ${infoUrl} (${info.error})`,
					hint: `A firewall on this computer may block port ${hub.port}, or the hub is stuck; see ${hubLogPath()}.`,
				});
			} else if (answeredId !== hub.hubId) {
				hubChecks.push({
					level: "fail",
					text: `${infoUrl} answers, but not as hub ${hub.hubId}`,
					hint: `Another program answers on port ${hub.port}; stop it or run the hub with --port.`,
				});
			} else {
				hubChecks.push({ level: "ok", text: `answers on ${infoUrl}` });
			}
		}
		if (!run) {
			hubChecks.push({
				level: "info",
				text: `${hubLogPath()} has no lines from the running hub (started in a terminal with \`phi remote serve\`?)`,
				hint: "Per-phone connection history below is unavailable for this hub run.",
			});
		}
	}

	// 2. Heliograph relay
	sections.push({ title: "relay", checks: await relayChecks(deps, hub, report) });

	// 3. Tailscale on this computer
	const tsChecks: DoctorCheck[] = [];
	sections.push({ title: "tailscale", checks: tsChecks });
	if (!cli) {
		tsChecks.push({
			level: "fail",
			text: "Tailscale CLI not found",
			hint: "Install Tailscale (https://tailscale.com/download) and log in.",
		});
	} else {
		tsChecks.push({ level: "ok", text: `CLI: ${cli}` });
		if (!ts) {
			const why = statusRun?.timedOut
				? `no answer in ${TIMEOUT.status / 1000} s`
				: (statusRun?.stderr.trim().split("\n")[0] ?? "");
			tsChecks.push({
				level: "fail",
				text: `\`tailscale status\` failed${why ? `: ${why}` : ""}`,
				hint: "Open Tailscale on this computer and log in.",
			});
		} else if (!tsRunning) {
			tsChecks.push({
				level: "fail",
				text: `Tailscale is ${ts.backendState ?? "in an unknown state"}`,
				hint: "Open Tailscale on this computer and connect (log in if asked).",
			});
		} else {
			tsChecks.push({
				level: ts.ip ? "ok" : "fail",
				text: ts.ip
					? `running; this computer is ${ts.ip}${ts.dnsName ? ` (${ts.dnsName})` : ""}`
					: "running, but this computer has no 100.x address",
			});
		}
		if (netcheck) {
			const udp = netcheck.timedOut ? undefined : parseNetcheckUdp(netcheck.stdout);
			report.tailscale.udp = udp;
			if (udp === true)
				tsChecks.push({ level: "ok", text: "UDP works from this network (direct connections possible)" });
			else if (udp === false)
				tsChecks.push({
					level: "info",
					text: "UDP is blocked on this network: direct connections are impossible from here, so traffic is relayed (DERP)",
					hint: "Phones still connect, more slowly. On a cloud VM, allow UDP out and inbound UDP 41641.",
				});
			else
				tsChecks.push({
					level: "info",
					text: netcheck.timedOut
						? `\`tailscale netcheck\` did not finish in ${TIMEOUT.netcheck / 1000} s`
						: "`tailscale netcheck` gave no UDP result",
				});
		}
	}

	// 3 + 4. Each paired device: its connections in hub.log, then a Tailscale ping to its last IP.
	if (devices.length === 0) {
		sections.push({
			title: "devices",
			checks: [{ level: "info", text: "no paired devices", hint: "Pair a phone with `phi remote pair`." }],
		});
	}
	devices.forEach((device, i) => {
		const history = histories[i];
		const lastIp = history.last?.ip;
		const checks: DoctorCheck[] = [];
		sections.push({ title: `device ${device.name} (${device.id})`, checks });
		const entry: DoctorDevice = {
			id: device.id,
			name: device.name,
			connected: device.connected,
			lastSeenAt: device.lastSeenAt,
			lastIp,
			recent: history.recent.slice(0, 3).map(({ connection, outcome }) => ({
				conn: connection.conn,
				at: connection.firstAt,
				ip: connection.ip,
				outcome,
				text: describeConnection(connection, outcome),
			})),
		};
		entry.endpoints = endpointCheck(lastIp);
		const phoneName = peerOf(lastIp ?? "")?.name ?? device.name;
		report.devices.push(entry);
		const lastConnected = history.last ? ` on ${when(history.last.firstAt)}` : "";
		checks.push({
			level: "info",
			text: `${device.connected ? "connected now" : `last seen ${relativeTime(device.lastSeenAt, now)}`}${lastIp ? `, last Tailscale IP ${lastIp}${lastConnected}` : ", no connection in hub.log"}`,
		});
		const details = entry.recent.map((r) => `#${r.conn} ${when(r.at)}: ${r.text}`);
		const live = hub?.appConnections?.find((app) => app.deviceId === device.id);
		if (history.lastRelay) {
			checks.push({
				level: "info",
				text: `last connection through the relay: #${history.lastRelay.conn} via ${history.lastRelay.relayNode} on ${when(history.lastRelay.firstAt)}`,
			});
		}
		if (live && !live.relayNode && live.lastPongAt === undefined && now - live.connectedAt > NO_PONG_MS) {
			entry.verdict = "one-way";
			checks.push({
				level: "fail",
				text: `connected ${formatDuration(now - live.connectedAt)} ago and has not answered one keepalive: the network path is one-way`,
				hint: oneWayHint(entry.endpoints, phoneName),
			});
		} else if (device.connected) {
			entry.verdict = "open";
			checks.push({
				level: "ok",
				text: `connected now${live?.relayNode ? ` (through the relay, node ${live.relayNode})` : ""}`,
			});
		} else if (run) {
			const verdict = deviceVerdict(history.recent);
			entry.verdict = verdict ?? "none";
			if (verdict === undefined) {
				checks.push({
					level: "info",
					text: `hasn't reached this computer since ${when(run.startedAt ?? now)}${hub ? " (when the hub started)" : ""}`,
					hint: HINT.notSince,
					details: history.last
						? [
								`last connection #${history.last.conn} ${when(history.last.firstAt)}: ${describeConnection(history.last)}`,
							]
						: undefined,
				});
			} else if (verdict === "one-way") {
				checks.push({
					level: "fail",
					text: "connects, then stops answering: the network path is one-way",
					hint: oneWayHint(entry.endpoints, phoneName),
					details,
				});
			} else if (verdict === "closed" || verdict === "open") {
				checks.push({ level: "ok", text: "recent connections look healthy", details });
			} else {
				checks.push({
					level: "info",
					text: "the last connection ended without a goodbye",
					hint: "Normal when the phone locks or switches networks.",
					details,
				});
			}
		}
		if (lastIp) {
			const ping = pingByIp.get(lastIp);
			const peer = peerOf(lastIp);
			const label = `tailscale ping ${lastIp}${peer ? ` (${peer.name}${peer.os ? `, ${peer.os}` : ""})` : ""}`;
			entry.ping = ping;
			if (!ping || ping.result === "skipped") {
				if (ping?.message === "not a peer in this tailnet") {
					checks.push({
						level: "fail",
						text: `${lastIp} is not a peer in this computer's tailnet`,
						hint: "The phone is logged in to another tailnet, or its Tailscale IP changed: check the account in the Tailscale app, then pair again with `phi remote pair`.",
					});
				} else
					checks.push({ level: "info", text: `${label}: skipped${ping?.message ? ` (${ping.message})` : ""}` });
			} else if (ping.result === "direct") {
				checks.push({ level: "ok", text: `${label}: direct via ${ping.via} in ${ping.ms} ms` });
			} else if (ping.result === "relay") {
				checks.push({
					level: "ok",
					text: `${label}: via ${ping.via} in ${ping.ms} ms`,
					hint: entry.endpoints?.result === "collision" ? HINT.relayCollision : HINT.noDirect,
				});
			} else if (ping.result === "no-reply") {
				const offline = peer?.online === false ? "; Tailscale shows the phone offline" : "";
				checks.push({ level: "fail", text: `${label}: no reply${offline}`, hint: HINT.noReply });
			} else {
				checks.push({ level: "info", text: `${label}: ${ping.message}` });
			}
		}
		const endpoints = entry.endpoints;
		if (endpoints?.result === "skipped") {
			checks.push({ level: "info", text: `endpoint check skipped: ${endpoints.message}` });
		} else if (endpoints?.result === "collision") {
			for (const { endpoint, peers } of endpoints.collisions ?? []) {
				checks.push({
					level: "fail",
					text: `${phoneName} and ${peers.join(", ")} both advertise the public endpoint ${endpoint} (${SOURCE_LABEL[endpoints.source ?? "netmap"]})`,
					hint: HINT.collision(peers.map((p) => p.replace(/ \(.*\)$/, "")).join(" and "), endpoint),
				});
			}
		} else if (endpoints?.result === "ok") {
			checks.push({
				level: "ok",
				text:
					endpoints.endpoints?.length === 0
						? "the phone advertises no public endpoint (nothing to collide)"
						: `no other device advertises the phone's public endpoint${endpoints.endpoints && endpoints.endpoints.length > 1 ? "s" : ""} ${endpoints.endpoints?.join(", ")}`,
			});
		}
	});

	// Apps refused at hello in this run (a phone whose pairing is gone has no device entry).
	const refused = refusedApps(run);
	if (refused.length > 0) {
		sections.push({
			title: "refused apps",
			checks: refused.map((r) => {
				const owner = devices.find((_, i) => histories[i].last?.ip === r.ip);
				const text = `an app at ${r.ip}${owner ? ` (last used by ${owner.name})` : ""} was refused ${r.count}x, last ${when(r.at)}: ${r.reason}`;
				return /token/.test(r.reason) ? { level: "fail", text, hint: HINT.rePair } : { level: "info", text };
			}),
		});
	}

	report.fails = sections.reduce((n, s) => n + s.checks.filter((c) => c.level === "fail").length, 0);
	return report;
}

/** Heliograph: on/off, links to every live node, mail, and a round trip through the relay. */
async function relayChecks(deps: DoctorDeps, hub: HubStatus | undefined, report: DoctorReport): Promise<DoctorCheck[]> {
	const { now } = deps;
	const checks: DoctorCheck[] = [];
	const config = deps.readRelayConfig?.();
	const envOff = relayDisabledByEnv(deps.env ?? process.env);
	if (!hub) {
		const on = config?.enabled !== false && !envOff;
		checks.push({
			level: "info",
			text: `the hub is not running; the relay is ${on ? "on" : "off"} for it${config ? "" : " (relay.json is created on its first start)"}`,
		});
		return checks;
	}
	const status = hub.relay;
	report.relay = status ? { status } : {};
	if (!status) {
		checks.push({
			level: "info",
			text: `hub v${hub.version} has no Heliograph relay`,
			hint: "Restart the hub on a phi with Heliograph (`phi remote stop`, then `phi remote start`).",
		});
		return checks;
	}
	if (!status.enabled) {
		const why =
			status.disabledBy === "env"
				? "PHI_REMOTE_RELAY=0 in the hub's environment"
				: status.disabledBy === "offline"
					? "PI_OFFLINE is set in the hub's environment"
					: "turned off in relay.json";
		checks.push({
			level: "info",
			text: `off (${why}): phones reach this hub over Tailscale only`,
			hint:
				status.disabledBy === "config"
					? "Turn it on with `phi remote relay enable`."
					: "Remove the variable from the hub's environment (login service or shell), then restart the hub.",
		});
		return checks;
	}
	const urls = status.urls.filter((url) => !isPlaceholderRelayUrl(url));
	checks.push({
		level: "ok",
		text: `on for ${status.person} (${status.personSource}) via ${urls.join(", ") || "no URL"}`,
	});
	if (urls.length === 0) {
		checks.push({
			level: "fail",
			text: "no relay URL",
			hint: "Set one with `phi remote relay urls <https://...>`.",
		});
		return checks;
	}
	const welcomed = status.links.filter((link) => link.state === "welcomed");
	const draining = status.links.filter((link) => link.state === "draining");
	if (welcomed.length === 0) {
		checks.push({
			level: "fail",
			text: `no link to the relay${status.lastError ? `: ${status.lastError.message} (${relativeTime(status.lastError.at, now)})` : ""}`,
			hint: `Check that this computer reaches ${urls[0]} (\`curl ${urls[0]}/healthz\` prints ok). The hub retries at least every 10 s; see ${hubLogPath()}.`,
		});
	} else {
		const details = status.links.map(
			(link) =>
				`${link.node ?? "?"} ${link.state}${link.welcomedAt ? `, up ${formatDuration(now - link.welcomedAt)}` : ""}${link.lastHbAt ? `, last hb ${formatDuration(now - link.lastHbAt)} ago` : ""} (${link.url})`,
		);
		checks.push({
			level: "ok",
			text: `linked to ${welcomed.length} relay node${welcomed.length === 1 ? "" : "s"}${draining.length ? ` (+${draining.length} draining)` : ""}`,
			details,
		});
		if (status.missing.length > 0) {
			checks.push({
				level: "fail",
				text: `no link yet to ${status.missing.length} of ${status.nodes.length} live relay nodes (${status.missing.join(", ")})`,
				hint: "Phones that land on those nodes wait for a retry. Usually clears within seconds (a node just started); if it stays, see hub.log `relay:` lines.",
			});
		} else if (status.nodes.length > 0) {
			checks.push({ level: "ok", text: `every live relay node covered (${status.nodes.length})` });
		}
	}
	const mail = status.mail;
	if (mail.received > 0 || mail.duplicates > 0 || mail.inProgress > 0) {
		checks.push({
			level: "info",
			text: `mail since the hub started: ${mail.delivered} delivered, ${mail.rejected} rejected, ${mail.inProgress} running, ${mail.duplicates} re-delivered${mail.lastAt ? `; last ${relativeTime(mail.lastAt, now)}` : ""}`,
		});
	}
	const phoneKey = config?.phoneKey;
	if (welcomed.length > 0 && deps.relaySelfTest && phoneKey && status.hubKey) {
		const url = urls[0];
		const result = await deps.relaySelfTest({ url, hubId: hub.hubId, phoneKey, hubKey: status.hubKey });
		report.relay = { status, selfTest: { url, ...result } };
		checks.push(
			result.ok
				? { level: "ok", text: `round trip through ${url} to this hub in ${result.ms} ms` }
				: {
						level: "fail",
						text: `round trip through ${url} failed: ${result.error}`,
						hint: "The links are up but a phone stream does not reach the hub. Check hub.log for `via relay` lines; restarting the hub re-creates its links.",
					},
		);
	}
	return checks;
}

// ---------------------------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------------------------

/** The report as text lines, like the phi-remote skill's doctor.sh (`ok` / `FAIL` / `..`). */
export function formatDoctorReport(report: DoctorReport): string[] {
	const mark = { ok: chalk.green("ok  "), fail: chalk.red("FAIL"), info: chalk.dim("..  ") };
	const lines: string[] = [];
	for (const section of report.sections) {
		lines.push(chalk.bold(section.title));
		for (const check of section.checks) {
			lines.push(`  ${mark[check.level]}  ${check.text}`);
			if (check.hint) lines.push(`        ${check.hint}`);
			for (const detail of check.details ?? []) lines.push(`        ${chalk.dim(detail)}`);
		}
	}
	lines.push("");
	lines.push(report.fails === 0 ? "All checks passed." : `${report.fails} check(s) failed.`);
	return lines;
}

// ---------------------------------------------------------------------------------------------
// I/O
// ---------------------------------------------------------------------------------------------

function readText(path: string): string {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return "";
	}
}

/** GET over plain node:http (no proxy dispatcher: the target is a Tailscale address). */
function getJson(url: string, timeoutMs: number): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const request = get(url, { timeout: timeoutMs }, (response) => {
			const chunks: Buffer[] = [];
			response.on("data", (chunk: Buffer) => chunks.push(chunk));
			response.on("end", () => {
				if (response.statusCode !== 200) return reject(new Error(`HTTP ${response.statusCode}`));
				try {
					resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
				} catch {
					reject(new Error("not JSON"));
				}
			});
			response.on("error", reject);
		});
		request.on("timeout", () => request.destroy(new Error(`no answer in ${timeoutMs / 1000} s`)));
		request.on("error", reject);
	});
}

export function defaultDoctorDeps(): DoctorDeps {
	return {
		cliVersion: VERSION,
		now: Date.now(),
		probeHub: () => probeHub(undefined, 2000),
		storedDevices: () => offlineDeviceInfos(),
		readHubLog: () => readText(`${hubLogPath()}.1`) + readText(hubLogPath()),
		tailscaleCli: () => findTailscaleCli(),
		run: runCommand,
		getJson,
		readRelayConfig: () => readRelayConfig(),
		relaySelfTest: (options) => relaySelfTest(options),
	};
}

/** `phi remote doctor [--json]`; resolves to the number of failed checks. */
export async function doctor(json: boolean, deps: DoctorDeps = defaultDoctorDeps()): Promise<number> {
	const report = await runDoctor(deps);
	const text = json ? JSON.stringify(report, null, 2) : formatDoctorReport(report).join("\n");
	process.stdout.write(`${text}\n`);
	return Math.min(report.fails, 125);
}
