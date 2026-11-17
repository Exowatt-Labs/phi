/**
 * The hub's links to the Heliograph relay (contract §4): one outbound WebSocket to every live relay
 * node, so a phone that lands on any node finds this hub there.
 *
 * - On open the hub sends `hub.hello`; the node answers `hub.welcome` (its id and the alive set),
 *   later `nodes` whenever the alive set changes.
 * - Both sides send `{t:"hb"}` every 15 s; a link with no frame for 45 s is closed.
 * - While a live node has no link, another link is opened (one attempt at a time, alternating over
 *   the URLs). A `4000 dup` (this attempt landed on a node that already has a link) is retried after
 *   ~250 ms, at most 30 times a minute; other failures back off 0.5 s → 10 s (±20 %), reset by any
 *   welcome. A `bye` (the node is draining) opens a replacement at once.
 * - Text frames are control; binary frames carry phone streams as `[u32 BE stream id][payload]`.
 *
 * Nothing here throws into the hub, and no relay at all is a normal state: the hub's Tailscale and
 * loopback listeners do not depend on it.
 */

import {
	LINK_CLOSE_DUP,
	LINK_CLOSE_UNAUTHORIZED,
	RELAY_BACKOFF_JITTER,
	RELAY_BACKOFF_MAX_MS,
	RELAY_BACKOFF_MIN_MS,
	RELAY_CONNECT_TIMEOUT_MS,
	RELAY_DUP_MAX_PER_MIN,
	RELAY_DUP_RETRY_MS,
	RELAY_HB_INTERVAL_MS,
	RELAY_IDLE_TIMEOUT_MS,
	RELAY_UNAUTHORIZED_RETRY_MS,
	RELAY_WELCOME_TIMEOUT_MS,
} from "./defaults.ts";
import { createRuntimeSocket, hubLinkUrl, type RelaySocket, type RelaySocketFactory } from "./ws-client.ts";

/** What `hub.hello` says about this hub (contract §4.1). */
export interface RelayHelloInfo {
	hubId: string;
	hubSecret: string;
	/** b64u(sha256(decoded phoneKey)). */
	phoneKeySha256: string;
	name: string;
	person: string;
	hubVersion: string;
}

export interface RelayWelcome {
	node: string;
	nodes: string[];
	person?: string;
	personalUrl: string | null;
	rootUrl?: string;
	serverTime?: number;
}

export interface RelayMailItem {
	id: string;
	blob: string;
	createdAt?: number;
	expiresAt?: number;
}

export type RelayLinkState = "connecting" | "open" | "welcomed" | "draining";

export interface RelayLinkInfo {
	id: number;
	/** Relay base URL this link went to. */
	url: string;
	node?: string;
	state: RelayLinkState;
	/** Epoch ms the WebSocket opened. */
	openedAt?: number;
	welcomedAt?: number;
	/** Last `hb` from the relay. */
	lastHbAt?: number;
	/** Last frame of any kind from the relay. */
	lastFrameAt?: number;
}

export interface RelayLinkTiming {
	hbMs: number;
	idleMs: number;
	welcomeTimeoutMs: number;
	connectTimeoutMs: number;
	backoffMinMs: number;
	backoffMaxMs: number;
	backoffJitter: number;
	dupRetryMs: number;
	dupMaxPerMin: number;
	unauthorizedRetryMs: number;
	/** Safety net: re-check coverage this often. */
	checkMs: number;
}

const DEFAULT_TIMING: RelayLinkTiming = {
	hbMs: RELAY_HB_INTERVAL_MS,
	idleMs: RELAY_IDLE_TIMEOUT_MS,
	welcomeTimeoutMs: RELAY_WELCOME_TIMEOUT_MS,
	connectTimeoutMs: RELAY_CONNECT_TIMEOUT_MS,
	backoffMinMs: RELAY_BACKOFF_MIN_MS,
	backoffMaxMs: RELAY_BACKOFF_MAX_MS,
	backoffJitter: RELAY_BACKOFF_JITTER,
	dupRetryMs: RELAY_DUP_RETRY_MS,
	dupMaxPerMin: RELAY_DUP_MAX_PER_MIN,
	unauthorizedRetryMs: RELAY_UNAUTHORIZED_RETRY_MS,
	checkMs: 5_000,
};

export interface RelayLinkEvents {
	/** A link was welcomed by a node. */
	welcome?(link: RelayLink, welcome: RelayWelcome): void;
	/** A phone stream opened on `link`. */
	open?(link: RelayLink, s: number, ip: string | undefined): void;
	data?(link: RelayLink, s: number, payload: Uint8Array): void;
	/** The relay closed stream `s` (the phone went away). */
	close?(link: RelayLink, s: number, code: number | undefined, reason: string | undefined): void;
	mail?(link: RelayLink, items: RelayMailItem[]): void;
	/** `link` is gone; every stream on it is too. */
	down?(link: RelayLink): void;
}

export interface RelayLinkManagerOptions {
	hello: () => RelayHelloInfo;
	/** Relay base URLs to alternate over (read at every attempt). */
	urls: () => readonly string[];
	events: RelayLinkEvents;
	socketFactory?: RelaySocketFactory;
	log?: (line: string) => void;
	timing?: Partial<RelayLinkTiming>;
	random?: () => number;
	now?: () => number;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.length > 0) : [];
}

/** One link to one relay node. */
export class RelayLink {
	readonly id: number;
	readonly url: string;
	node: string | undefined;
	state: RelayLinkState = "connecting";
	readonly createdAt: number;
	openedAt: number | undefined;
	welcomedAt: number | undefined;
	lastHbAt: number | undefined;
	lastFrameAt: number | undefined;
	/** Set once the link is gone (closed by either side, or failed). */
	gone = false;
	/** Close code and reason, once gone. */
	closeCode: number | undefined;
	closeReason: string | undefined;
	/** A `bye` came: the node is going away. */
	byeAt: number | undefined;
	/** @internal */
	socket: RelaySocket | undefined;
	/** @internal */
	timer: NodeJS.Timeout | undefined;

	constructor(id: number, url: string, now: number) {
		this.id = id;
		this.url = url;
		this.createdAt = now;
	}

	get bufferedAmount(): number {
		return this.socket?.bufferedAmount ?? 0;
	}

	/** Send a control frame; false when the link is not up. */
	sendControl(frame: Record<string, unknown>): boolean {
		if (this.gone || !this.socket || this.state === "connecting") return false;
		this.socket.sendText(JSON.stringify(frame));
		return true;
	}

	/** Send stream data `[u32 BE s][payload]`; false when the link is not up. */
	sendData(s: number, payload: Uint8Array): boolean {
		if (this.gone || !this.socket || (this.state !== "welcomed" && this.state !== "draining")) return false;
		const frame = new Uint8Array(4 + payload.length);
		new DataView(frame.buffer).setUint32(0, s >>> 0, false);
		frame.set(payload, 4);
		this.socket.sendBinary(frame);
		return true;
	}

	/** Ask the relay to close stream `s` on the phone's side. */
	closeStream(s: number, code?: number, reason?: string): boolean {
		return this.sendControl({
			t: "close",
			s,
			...(code !== undefined ? { code } : {}),
			...(reason ? { reason: reason.slice(0, 120) } : {}),
		});
	}

	info(): RelayLinkInfo {
		return {
			id: this.id,
			url: this.url,
			...(this.node ? { node: this.node } : {}),
			state: this.state,
			...(this.openedAt !== undefined ? { openedAt: this.openedAt } : {}),
			...(this.welcomedAt !== undefined ? { welcomedAt: this.welcomedAt } : {}),
			...(this.lastHbAt !== undefined ? { lastHbAt: this.lastHbAt } : {}),
			...(this.lastFrameAt !== undefined ? { lastFrameAt: this.lastFrameAt } : {}),
		};
	}
}

export interface RelayLinksStatus {
	links: RelayLinkInfo[];
	/** The alive node set the relay last reported. */
	nodes: string[];
	/** Alive nodes without a welcomed link. */
	missing: string[];
	/** Attempts so far (links opened). */
	attempts: number;
	/** Epoch ms of the next attempt, when one is scheduled. */
	nextAttemptAt?: number;
	lastWelcomeAt?: number;
	lastError?: { at: number; message: string };
}

export class RelayLinkManager {
	private readonly opts: RelayLinkManagerOptions;
	private readonly timing: RelayLinkTiming;
	private readonly factory: RelaySocketFactory;
	private readonly random: () => number;
	private readonly now: () => number;
	private readonly links = new Set<RelayLink>();
	private nodes: string[] = [];
	private seq = 0;
	private urlTurn = 0;
	private connecting: RelayLink | undefined;
	private attemptTimer: NodeJS.Timeout | undefined;
	private nextAttemptAt: number | undefined;
	private checkTimer: NodeJS.Timeout | undefined;
	/** Consecutive failures since the last welcome. */
	private failures = 0;
	/** Earliest time the next attempt may start. */
	private notBefore = 0;
	private readonly dupTimes: number[] = [];
	private running = false;
	private lastWelcomeAt: number | undefined;
	private lastError: { at: number; message: string } | undefined;

	constructor(options: RelayLinkManagerOptions) {
		this.opts = options;
		this.timing = { ...DEFAULT_TIMING, ...options.timing };
		this.factory = options.socketFactory ?? createRuntimeSocket;
		this.random = options.random ?? Math.random;
		this.now = options.now ?? Date.now;
	}

	get started(): boolean {
		return this.running;
	}

	start(): void {
		if (this.running) return;
		this.running = true;
		this.failures = 0;
		this.notBefore = 0;
		this.checkTimer = setInterval(() => this.guard(() => this.ensure()), this.timing.checkMs);
		this.checkTimer.unref?.();
		this.ensure();
	}

	/** Close every link and stop reconnecting. */
	stop(): void {
		if (!this.running) return;
		this.running = false;
		if (this.checkTimer) clearInterval(this.checkTimer);
		if (this.attemptTimer) clearTimeout(this.attemptTimer);
		this.checkTimer = undefined;
		this.attemptTimer = undefined;
		this.nextAttemptAt = undefined;
		for (const link of [...this.links]) this.closeLink(link, 1000, "hub stopping");
		this.connecting = undefined;
		this.nodes = [];
	}

	/** A welcomed link, preferring the most recently welcomed (for mail acks). */
	anyLink(): RelayLink | undefined {
		let best: RelayLink | undefined;
		for (const link of this.links) {
			if (link.state !== "welcomed") continue;
			if (!best || (link.welcomedAt ?? 0) > (best.welcomedAt ?? 0)) best = link;
		}
		return best;
	}

	status(): RelayLinksStatus {
		return {
			links: [...this.links].map((link) => link.info()),
			nodes: [...this.nodes],
			missing: this.missingNodes(),
			attempts: this.seq,
			...(this.nextAttemptAt !== undefined ? { nextAttemptAt: this.nextAttemptAt } : {}),
			...(this.lastWelcomeAt !== undefined ? { lastWelcomeAt: this.lastWelcomeAt } : {}),
			...(this.lastError ? { lastError: { ...this.lastError } } : {}),
		};
	}

	// ------------------------------------------------------------------------------------------

	private log(line: string): void {
		try {
			this.opts.log?.(line);
		} catch {
			// logging never breaks the links
		}
	}

	/** Run `fn`, never letting an error out (a handler bug must not take the hub down). */
	private guard(fn: () => void): void {
		try {
			fn();
		} catch (error) {
			this.log(`relay: internal error: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private emit<K extends keyof RelayLinkEvents>(name: K, ...args: Parameters<NonNullable<RelayLinkEvents[K]>>): void {
		const handler = this.opts.events[name] as ((...a: unknown[]) => void) | undefined;
		if (!handler) return;
		try {
			handler(...args);
		} catch (error) {
			this.log(`relay: ${name} handler failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private covered(): Set<string> {
		const nodes = new Set<string>();
		for (const link of this.links) if (link.state === "welcomed" && link.node) nodes.add(link.node);
		return nodes;
	}

	private missingNodes(): string[] {
		const covered = this.covered();
		return this.nodes.filter((node) => !covered.has(node));
	}

	/** Whether another link is wanted: none is welcomed yet, or a live node has none. */
	private wantLink(): boolean {
		return this.covered().size === 0 || this.missingNodes().length > 0;
	}

	/** Open a link now or schedule one, if one is wanted and none is in flight. */
	private ensure(): void {
		if (!this.running || this.connecting || this.attemptTimer || !this.wantLink()) return;
		const delay = Math.max(0, this.notBefore - this.now());
		if (delay === 0) {
			this.attempt();
			return;
		}
		this.nextAttemptAt = this.now() + delay;
		this.attemptTimer = setTimeout(() => {
			this.attemptTimer = undefined;
			this.nextAttemptAt = undefined;
			this.guard(() => this.ensure());
		}, delay);
		this.attemptTimer.unref?.();
	}

	private attempt(): void {
		const urls = this.opts.urls();
		if (urls.length === 0) {
			this.failed("no relay URL configured");
			return;
		}
		const base = urls[this.urlTurn++ % urls.length];
		const link = new RelayLink(++this.seq, base, this.now());
		this.links.add(link);
		this.connecting = link;
		let target: string;
		try {
			target = hubLinkUrl(base);
		} catch {
			this.links.delete(link);
			this.connecting = undefined;
			link.gone = true;
			this.failed(`invalid relay URL ${base}`);
			return;
		}
		link.timer = setTimeout(
			() => this.guard(() => this.closeLink(link, 1000, "connect timeout")),
			this.timing.connectTimeoutMs,
		);
		link.timer.unref?.();
		link.socket = this.factory(target, {
			onOpen: () => this.guard(() => this.onOpen(link)),
			onText: (text) => this.guard(() => this.onText(link, text)),
			onBinary: (data) => this.guard(() => this.onBinary(link, data)),
			onClose: (code, reason) => this.guard(() => this.onClose(link, code, reason)),
		});
	}

	private onOpen(link: RelayLink): void {
		if (link.gone) return;
		link.state = "open";
		link.openedAt = this.now();
		link.lastFrameAt = link.openedAt;
		const hello = this.opts.hello();
		link.socket?.sendText(JSON.stringify({ t: "hub.hello", v: 1, ...hello }));
		if (link.timer) clearTimeout(link.timer);
		link.timer = setTimeout(
			() => this.guard(() => this.closeLink(link, 1000, "no welcome")),
			this.timing.welcomeTimeoutMs,
		);
		link.timer.unref?.();
	}

	private onText(link: RelayLink, text: string): void {
		if (link.gone) return;
		link.lastFrameAt = this.now();
		let frame: unknown;
		try {
			frame = JSON.parse(text);
		} catch {
			return;
		}
		if (!isObject(frame) || typeof frame.t !== "string") return;
		switch (frame.t) {
			case "hb":
				link.lastHbAt = link.lastFrameAt;
				return;
			case "hub.welcome":
				this.onWelcome(link, frame);
				return;
			case "nodes":
				this.setNodes(stringList(frame.nodes));
				return;
			case "bye":
				link.byeAt = this.now();
				if (link.state === "welcomed") link.state = "draining";
				this.log(`relay: node ${link.node ?? "?"} is going away (bye); opening a replacement link`);
				// A replacement right away, not after a backoff.
				this.notBefore = 0;
				this.ensure();
				return;
			default:
				break;
		}
		if (link.state !== "welcomed" && link.state !== "draining") return;
		const s = typeof frame.s === "number" && Number.isInteger(frame.s) && frame.s >= 0 ? frame.s : undefined;
		switch (frame.t) {
			case "open":
				if (s !== undefined) this.emit("open", link, s, typeof frame.ip === "string" ? frame.ip : undefined);
				return;
			case "close":
				if (s !== undefined)
					this.emit(
						"close",
						link,
						s,
						typeof frame.code === "number" ? frame.code : undefined,
						typeof frame.reason === "string" ? frame.reason : undefined,
					);
				return;
			case "mail": {
				const items: RelayMailItem[] = [];
				for (const item of Array.isArray(frame.items) ? frame.items : []) {
					if (!isObject(item) || typeof item.id !== "string" || typeof item.blob !== "string") continue;
					items.push({
						id: item.id,
						blob: item.blob,
						...(typeof item.createdAt === "number" ? { createdAt: item.createdAt } : {}),
						...(typeof item.expiresAt === "number" ? { expiresAt: item.expiresAt } : {}),
					});
				}
				if (items.length > 0) this.emit("mail", link, items);
				return;
			}
			default:
				return;
		}
	}

	private onWelcome(link: RelayLink, frame: Record<string, unknown>): void {
		if (typeof frame.node !== "string" || !frame.node) return;
		const welcome: RelayWelcome = {
			node: frame.node,
			nodes: stringList(frame.nodes),
			...(typeof frame.person === "string" ? { person: frame.person } : {}),
			personalUrl: typeof frame.personalUrl === "string" ? frame.personalUrl : null,
			...(typeof frame.rootUrl === "string" ? { rootUrl: frame.rootUrl } : {}),
			...(typeof frame.serverTime === "number" ? { serverTime: frame.serverTime } : {}),
		};
		if (link.timer) clearTimeout(link.timer);
		link.node = welcome.node;
		link.state = "welcomed";
		link.welcomedAt = this.now();
		this.lastWelcomeAt = link.welcomedAt;
		if (this.connecting === link) this.connecting = undefined;
		this.failures = 0;
		this.notBefore = 0;
		this.lastError = undefined;
		// Heartbeat and idle check for the life of the link.
		link.timer = setInterval(() => this.guard(() => this.tick(link)), this.timing.hbMs);
		link.timer.unref?.();
		this.log(`relay: linked to node ${welcome.node} via ${link.url} (${welcome.nodes.length} live)`);
		this.setNodes(welcome.nodes.length > 0 ? welcome.nodes : [welcome.node], false);
		this.emit("welcome", link, welcome);
		this.ensure();
	}

	private tick(link: RelayLink): void {
		if (link.gone) return;
		if (this.now() - (link.lastFrameAt ?? link.createdAt) > this.timing.idleMs) {
			this.log(
				`relay: link to node ${link.node ?? "?"} silent for ${Math.round(this.timing.idleMs / 1000)} s; closing it`,
			);
			this.closeLink(link, 1000, "idle");
			return;
		}
		link.socket?.sendText('{"t":"hb"}');
	}

	private setNodes(nodes: string[], ensure = true): void {
		this.nodes = [...new Set(nodes)];
		if (ensure) this.ensure();
	}

	private onBinary(link: RelayLink, data: Uint8Array): void {
		if (link.gone) return;
		link.lastFrameAt = this.now();
		if ((link.state !== "welcomed" && link.state !== "draining") || data.length < 4) return;
		const s = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0, false);
		this.emit("data", link, s, data.subarray(4));
	}

	/** Close `link` from this side; its close handling runs as for any close. */
	private closeLink(link: RelayLink, code: number, reason: string): void {
		if (link.gone) return;
		if (link.socket) link.socket.close(code, reason);
		else this.onClose(link, code, reason);
		// A transport that does not report its own close still ends here.
		if (!link.gone) this.onClose(link, code, reason);
	}

	private onClose(link: RelayLink, code: number, reason: string): void {
		if (link.gone) return;
		link.gone = true;
		link.closeCode = code;
		link.closeReason = reason;
		if (link.timer) {
			clearTimeout(link.timer);
			clearInterval(link.timer);
			link.timer = undefined;
		}
		this.links.delete(link);
		const wasWelcomed = link.welcomedAt !== undefined;
		if (this.connecting === link) this.connecting = undefined;
		if (wasWelcomed) this.emit("down", link);
		if (!this.running) return;
		const now = this.now();
		if (!wasWelcomed && code === LINK_CLOSE_DUP) {
			// Landed on a node this hub already has a link to: try again shortly (capped per minute).
			while (this.dupTimes.length > 0 && now - this.dupTimes[0] >= 60_000) this.dupTimes.shift();
			this.dupTimes.push(now);
			const wait =
				this.dupTimes.length >= this.timing.dupMaxPerMin
					? this.dupTimes[0] + 60_000 - now
					: this.timing.dupRetryMs * (0.8 + 0.4 * this.random());
			this.notBefore = Math.max(this.notBefore, now + wait);
		} else if (code === LINK_CLOSE_UNAUTHORIZED) {
			this.lastError = {
				at: now,
				message: `the relay refused this hub's secret (4401${reason ? ` ${reason}` : ""}); another hub may be using hub id ${this.opts.hello().hubId}`,
			};
			this.log(`relay: ${this.lastError.message}`);
			this.notBefore = now + this.timing.unauthorizedRetryMs;
		} else if (link.byeAt !== undefined) {
			// Drained node: its replacement was already requested at bye.
			this.log(`relay: link to node ${link.node ?? "?"} closed after bye`);
		} else {
			const what = wasWelcomed ? `link to node ${link.node ?? "?"} closed` : `link attempt to ${link.url} failed`;
			this.failed(`${what} (${code}${reason ? ` ${reason}` : ""})`);
		}
		this.ensure();
	}

	/** Record a failure and push the next attempt out by the backoff. */
	private failed(message: string): void {
		const now = this.now();
		this.failures++;
		const base = Math.min(this.timing.backoffMaxMs, this.timing.backoffMinMs * 2 ** (this.failures - 1));
		const jitter = 1 + this.timing.backoffJitter * (2 * this.random() - 1);
		this.notBefore = Math.max(this.notBefore, now + Math.round(base * jitter));
		// One log line per failure streak step until it reaches the cap, then once a minute.
		if (base < this.timing.backoffMaxMs || !this.lastError || now - this.lastError.at >= 60_000) {
			this.log(`relay: ${message}; retrying in ${((this.notBefore - now) / 1000).toFixed(1)} s`);
			this.lastError = { at: now, message };
		} else {
			this.lastError = { at: this.lastError.at, message };
		}
		if (this.connecting?.gone) this.connecting = undefined;
		if (!this.running) return;
		this.ensure();
	}
}
