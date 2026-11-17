/**
 * Heliograph inside the hub: identity (relay.json), the links to every relay node, phone streams
 * (handed to the hub as `AppSocket`s) and mail. The hub owns what the phone may do; this module
 * owns how the bytes get there. Every failure here is logged and contained: the hub keeps serving
 * loopback and Tailscale whatever the relay does.
 */

import {
	effectiveRelayUrls,
	fromB64u,
	loadOrCreateRelayConfig,
	normalizeRelayUrl,
	type PersonDeps,
	type PersonSource,
	type RelayConfig,
	readRelayConfig,
	relayDisabledByEnv,
	resolvePerson,
	rootRelayUrls,
	sha256OfB64u,
	writeRelayConfig,
} from "./config.ts";
import { isPlaceholderRelayUrl, RELAY_HTTP_TIMEOUT_MS } from "./defaults.ts";
import {
	type RelayHelloInfo,
	type RelayLink,
	type RelayLinkInfo,
	RelayLinkManager,
	type RelayLinkTiming,
	type RelayMailItem,
	type RelayWelcome,
} from "./links.ts";
import { MailSeenStore, type MailState, type OpenedMail, openMailItem } from "./mail.ts";
import { RelayStream } from "./stream.ts";
import type { RelaySocketFactory } from "./ws-client.ts";

export type RelayDisabledBy = "env" | "config" | "offline";

/** `status.relay` (hub status, `phi remote status --json`, `phi remote doctor`). */
export interface RelayStatus {
	enabled: boolean;
	disabledBy?: RelayDisabledBy;
	person: string;
	personSource: PersonSource;
	urls: string[];
	urlsPinned: boolean;
	/** The hub's static public key (b64u), as in the pairing link `pk`. */
	hubKey?: string;
	links: RelayLinkInfo[];
	/** Alive relay nodes as the relay last reported them. */
	nodes: string[];
	/** Alive nodes this hub has no link to yet. */
	missing: string[];
	nextAttemptAt?: number;
	lastWelcomeAt?: number;
	lastError?: { at: number; message: string };
	/** Phone streams open through the relay. */
	streams: number;
	mail: {
		received: number;
		delivered: number;
		rejected: number;
		duplicates: number;
		inProgress: number;
		lastAt?: number;
		/** Ids remembered in mail-seen.json. */
		seen: number;
	};
	/** The last `GET /v1/people/<person>`. */
	lookup?: { at: number; result: "ok" | "not_found" | "error" | "skipped"; message?: string };
}

/** What `welcome.relay` and the pairing link carry (contract §7). */
export interface RelayPhoneInfo {
	hubKey: string;
	phoneKey: string;
	urls: string[];
	person: string;
}

export type FetchJson = (url: string, timeoutMs: number) => Promise<{ status: number; body: unknown }>;

export interface HubRelayOptions {
	hubId: string;
	name: string;
	version: string;
	log: (line: string) => void;
	/** Largest frame a stream accepts before `hello` (the hub's pre-auth cap). */
	preAuthMaxMessage: number;
	/** A phone stream opened: hand it to the connection handler. */
	onStream: (stream: RelayStream) => void;
	/** The `hello` token check: does `token` belong to `deviceId`? */
	verifyDevice: (deviceId: string, token: string) => boolean;
	/** Run one opened mail frame; resolves with the outcome to ack. */
	executeMail: (mail: OpenedMail) => Promise<{ state: MailState; detail?: string }>;
	env?: NodeJS.ProcessEnv;
	configPath?: string;
	mailSeenPath?: string;
	socketFactory?: RelaySocketFactory;
	fetchJson?: FetchJson;
	timing?: Partial<RelayLinkTiming>;
	person?: PersonDeps;
	now?: () => number;
}

function truthy(value: string | undefined): boolean {
	const v = value?.trim().toLowerCase();
	return !!v && v !== "0" && v !== "false" && v !== "no" && v !== "off";
}

async function defaultFetchJson(url: string, timeoutMs: number): Promise<{ status: number; body: unknown }> {
	const response = await fetch(url, {
		signal: AbortSignal.timeout(timeoutMs),
		headers: { accept: "application/json" },
	});
	const text = await response.text();
	let body: unknown;
	try {
		body = text ? JSON.parse(text) : undefined;
	} catch {
		body = undefined;
	}
	return { status: response.status, body };
}

const short = (id: string) => (id.length > 12 ? `${id.slice(0, 12)}…` : id);

export class HubRelay {
	private readonly opts: HubRelayOptions;
	private readonly env: NodeJS.ProcessEnv;
	private readonly now: () => number;
	private config: RelayConfig | undefined;
	private person: { person: string; source: PersonSource } = { person: "unknown", source: "os" };
	private hubKey: { priv: Uint8Array; pub: Uint8Array } | undefined;
	private links: RelayLinkManager | undefined;
	private readonly streams = new Map<string, RelayStream>();
	private seen: MailSeenStore | undefined;
	private readonly inFlight = new Set<string>();
	private readonly stats = {
		received: 0,
		delivered: 0,
		rejected: 0,
		duplicates: 0,
		lastAt: undefined as number | undefined,
	};
	private lookup: RelayStatus["lookup"];
	private stopped = false;

	constructor(options: HubRelayOptions) {
		this.opts = options;
		this.env = options.env ?? process.env;
		this.now = options.now ?? Date.now;
	}

	/** Load (or create) relay.json and, unless disabled, start linking. Never throws. */
	start(): void {
		this.stopped = false;
		try {
			const { config, created } = loadOrCreateRelayConfig(this.opts.configPath, (why) => this.log(`relay: ${why}`));
			this.config = config;
			if (created) this.log("relay: created this hub's relay identity (relay.json)");
		} catch (error) {
			this.log(`relay: cannot read or create relay.json: ${error instanceof Error ? error.message : String(error)}`);
			this.config = undefined;
			return;
		}
		this.apply();
	}

	/** Re-read relay.json (changed by `phi remote relay ...`) and restart the links if it matters. */
	reload(): RelayStatus {
		const before = this.config;
		const next = readRelayConfig(this.opts.configPath);
		if (!next) {
			this.start();
			return this.status();
		}
		this.config = next;
		const restart =
			!before ||
			before.enabled !== next.enabled ||
			before.person !== next.person ||
			before.urlsPinned !== next.urlsPinned ||
			(next.urlsPinned === true && before.urls.join(" ") !== next.urls.join(" "));
		if (restart && !this.stopped) {
			this.stopLinks();
			this.apply();
		}
		return this.status();
	}

	stop(): void {
		this.stopped = true;
		this.stopLinks();
	}

	/** Why the relay is off, or undefined when it is on. */
	disabledBy(): RelayDisabledBy | undefined {
		if (relayDisabledByEnv(this.env)) return "env";
		if (truthy(this.env.PI_OFFLINE)) return "offline";
		if (this.config && !this.config.enabled) return "config";
		if (!this.config) return "config";
		return undefined;
	}

	/** Heliograph is on and has an identity: `welcome` advertises `relay` and `mail`. */
	get active(): boolean {
		return this.links !== undefined && !this.stopped;
	}

	/** `welcome.relay` and the pairing link's relay fields, when active. */
	phoneInfo(): RelayPhoneInfo | undefined {
		if (!this.active || !this.config) return undefined;
		return {
			hubKey: this.config.hubKey.pub,
			phoneKey: this.config.phoneKey,
			urls: effectiveRelayUrls(this.config),
			person: this.person.person,
		};
	}

	status(): RelayStatus {
		const links = this.links?.status();
		const disabledBy = this.disabledBy();
		return {
			enabled: !disabledBy && this.active,
			...(disabledBy ? { disabledBy } : {}),
			person: this.person.person,
			personSource: this.person.source,
			urls: this.config ? effectiveRelayUrls(this.config) : [],
			urlsPinned: this.config?.urlsPinned === true,
			...(this.config ? { hubKey: this.config.hubKey.pub } : {}),
			links: links?.links ?? [],
			nodes: links?.nodes ?? [],
			missing: links?.missing ?? [],
			...(links?.nextAttemptAt !== undefined ? { nextAttemptAt: links.nextAttemptAt } : {}),
			...(links?.lastWelcomeAt !== undefined ? { lastWelcomeAt: links.lastWelcomeAt } : {}),
			...(links?.lastError ? { lastError: links.lastError } : {}),
			streams: this.streams.size,
			mail: {
				received: this.stats.received,
				delivered: this.stats.delivered,
				rejected: this.stats.rejected,
				duplicates: this.stats.duplicates,
				inProgress: this.inFlight.size,
				...(this.stats.lastAt !== undefined ? { lastAt: this.stats.lastAt } : {}),
				seen: this.seen?.size ?? 0,
			},
			...(this.lookup ? { lookup: this.lookup } : {}),
		};
	}

	// ------------------------------------------------------------------------------------------

	private log(line: string): void {
		try {
			this.opts.log(line);
		} catch {
			// never
		}
	}

	private apply(): void {
		const config = this.config;
		if (!config) return;
		this.person = resolvePerson(config, { env: this.env, ...this.opts.person });
		const disabled = this.disabledBy();
		if (disabled) {
			const why =
				disabled === "env"
					? "PHI_REMOTE_RELAY=0"
					: disabled === "offline"
						? "PI_OFFLINE is set"
						: "relay.json (phi remote relay enable turns it on)";
			this.log(`relay: off (${why})`);
			return;
		}
		try {
			this.hubKey = { priv: fromB64u(config.hubKey.priv), pub: fromB64u(config.hubKey.pub) };
			this.seen ??= new MailSeenStore(this.opts.mailSeenPath, { now: this.now });
		} catch (error) {
			this.log(`relay: cannot start: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}
		const links = new RelayLinkManager({
			hello: () => this.hello(),
			urls: () => (this.config ? effectiveRelayUrls(this.config).filter((u) => !isPlaceholderRelayUrl(u)) : []),
			socketFactory: this.opts.socketFactory,
			log: (line) => this.log(line),
			timing: this.opts.timing,
			now: this.now,
			events: {
				welcome: (link, welcome) => this.onWelcome(link, welcome),
				open: (link, s, ip) => this.onOpen(link, s, ip),
				data: (link, s, payload) => this.streams.get(`${link.id}:${s}`)?.push(payload),
				close: (link, s, code, reason) => this.streams.get(`${link.id}:${s}`)?.peerClosed(code, reason),
				mail: (link, items) => this.onMail(link, items),
				down: (link) => {
					for (const stream of [...this.streams.values()]) if (stream.link === link) stream.linkLost();
				},
			},
		});
		this.links = links;
		this.log(
			`relay: on for ${this.person.person} (${this.person.source}) via ${effectiveRelayUrls(config).join(", ") || "no URL"}`,
		);
		links.start();
		void this.lookupPeople();
	}

	private stopLinks(): void {
		const links = this.links;
		this.links = undefined;
		links?.stop();
		for (const stream of [...this.streams.values()]) stream.linkLost();
		this.streams.clear();
	}

	private hello(): RelayHelloInfo {
		const config = this.config as RelayConfig;
		return {
			hubId: this.opts.hubId,
			hubSecret: config.hubSecret,
			phoneKeySha256: sha256OfB64u(config.phoneKey),
			name: this.opts.name,
			person: this.person.person,
			hubVersion: this.opts.version,
		};
	}

	/** Learned URLs (personal first, root last) into relay.json, unless they were pinned by hand. */
	private learnUrls(urls: string[]): void {
		const clean = [...new Set(urls.map((u) => normalizeRelayUrl(u)).filter((u): u is string => !!u))];
		if (clean.length === 0) return;
		try {
			const current = readRelayConfig(this.opts.configPath) ?? this.config;
			if (!current || current.urlsPinned) return;
			if (current.urls.join(" ") === clean.join(" ")) {
				this.config = current;
				return;
			}
			const next: RelayConfig = { ...current, urls: clean };
			writeRelayConfig(next, this.opts.configPath);
			this.config = next;
			this.log(`relay: URLs now ${clean.join(", ")}`);
		} catch (error) {
			this.log(`relay: could not save relay.json: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	/** Ask the root for this person's own distribution (contract §3 `GET /v1/people/:person`). */
	private async lookupPeople(): Promise<void> {
		const config = this.config;
		if (!config || config.urlsPinned) {
			this.lookup = { at: this.now(), result: "skipped", message: "URLs set by hand" };
			return;
		}
		const roots = rootRelayUrls().filter((u) => !isPlaceholderRelayUrl(u));
		if (roots.length === 0) {
			this.lookup = { at: this.now(), result: "skipped", message: "no relay root URL is configured in this build" };
			return;
		}
		const fetchJson = this.opts.fetchJson ?? defaultFetchJson;
		let lastMessage = "";
		for (const root of roots) {
			if (this.stopped) return;
			try {
				const { status, body } = await fetchJson(
					`${root}/v1/people/${encodeURIComponent(this.person.person)}`,
					RELAY_HTTP_TIMEOUT_MS,
				);
				if (
					status === 200 &&
					body &&
					typeof body === "object" &&
					Array.isArray((body as { urls?: unknown }).urls)
				) {
					const urls = ((body as { urls: unknown[] }).urls ?? []).filter(
						(u): u is string => typeof u === "string",
					);
					this.lookup = { at: this.now(), result: "ok" };
					if (!this.stopped) this.learnUrls([...urls, root]);
					return;
				}
				if (status === 404) {
					this.lookup = {
						at: this.now(),
						result: "not_found",
						message: `the relay has no personal URL for ${this.person.person}`,
					};
					if (!this.stopped) this.learnUrls([root]);
					return;
				}
				lastMessage = `HTTP ${status}`;
			} catch (error) {
				lastMessage = error instanceof Error ? error.message : String(error);
			}
		}
		this.lookup = { at: this.now(), result: "error", message: lastMessage };
		this.log(
			`relay: people lookup for ${this.person.person} failed (${lastMessage}); using ${effectiveRelayUrls(config).join(", ")}`,
		);
	}

	/**
	 * `hub.welcome` carries the person's personal URL from the relay's people table. Adopt it
	 * (personal first, root second) whenever it is set and differs, so a person record created after
	 * the hub started is picked up on the next link without a restart. A null one changes nothing:
	 * it never drops a personal URL learned earlier.
	 */
	private onWelcome(_link: RelayLink, welcome: RelayWelcome): void {
		if (!this.config || this.config.urlsPinned || this.stopped) return;
		if (typeof welcome.personalUrl !== "string" || welcome.personalUrl.length === 0) return;
		const root = welcome.rootUrl && welcome.rootUrl.length > 0 ? [welcome.rootUrl] : rootRelayUrls();
		this.learnUrls([welcome.personalUrl, ...root]);
	}

	private onOpen(link: RelayLink, s: number, ip: string | undefined): void {
		const key = `${link.id}:${s}`;
		this.streams.get(key)?.linkLost();
		if (!this.hubKey) {
			link.closeStream(s, 1011, "relay not ready");
			return;
		}
		const stream = new RelayStream(link, s, ip, {
			hubKey: this.hubKey,
			hubId: this.opts.hubId,
			maxMessageBytes: this.opts.preAuthMaxMessage,
			now: this.now,
		});
		this.streams.set(key, stream);
		stream.once("close", () => {
			if (this.streams.get(key) === stream) this.streams.delete(key);
		});
		try {
			this.opts.onStream(stream);
		} catch (error) {
			this.log(`relay: stream setup failed: ${error instanceof Error ? error.message : String(error)}`);
			stream.close(1011, "internal error");
		}
	}

	/**
	 * Whether mail `id` ran (or is running, or may have run) here: a live prompt with this clientId is
	 * then a duplicate. A rejected mail did not run, so its live copy still goes through.
	 */
	mailSeen(id: string): boolean {
		const state = this.seen?.get(id)?.state;
		return this.inFlight.has(id) || state === "delivered" || state === "pending";
	}

	private ack(link: RelayLink, id: string, state: MailState, detail?: string): void {
		const target = link.gone ? this.links?.anyLink() : link;
		target?.sendControl({ t: "mail.ack", items: [{ id, state, ...(detail ? { detail } : {}) }] });
	}

	private record(id: string, state: MailState, detail: string | undefined): void {
		this.stats.lastAt = this.now();
		if (state === "delivered") this.stats.delivered++;
		else this.stats.rejected++;
		this.seen?.set(id, { state, ...(detail ? { detail } : {}), at: this.now() });
	}

	private onMail(link: RelayLink, items: RelayMailItem[]): void {
		const seen = this.seen;
		const hubKey = this.hubKey;
		if (!seen || !hubKey) return;
		for (const item of items) {
			if (this.inFlight.has(item.id)) continue;
			const known = seen.get(item.id);
			if (known) {
				this.stats.duplicates++;
				if (known.state === "pending") {
					// It was running when the hub stopped: its outcome is unknown, so it is not run again.
					this.record(item.id, "rejected", "interrupted");
					this.log(`mail ${short(item.id)}: rejected (interrupted: the hub stopped while it ran)`);
					this.ack(link, item.id, "rejected", "interrupted");
				} else {
					this.ack(link, item.id, known.state, known.detail);
				}
				continue;
			}
			this.stats.received++;
			const opened = openMailItem(
				item,
				{ hubKey, hubId: this.opts.hubId },
				(deviceId, token) => this.opts.verifyDevice(deviceId, token),
				this.now(),
			);
			if ("reject" in opened) {
				this.record(item.id, "rejected", opened.reject);
				this.log(`mail ${short(item.id)} via relay ${link.node ?? "?"}: rejected (${opened.reject})`);
				this.ack(link, item.id, "rejected", opened.reject);
				continue;
			}
			seen.set(item.id, { state: "pending", at: this.now() });
			this.inFlight.add(item.id);
			this.log(
				`mail ${short(item.id)} via relay ${link.node ?? "?"}: ${String(opened.frame.t)} from ${opened.deviceId}`,
			);
			this.opts
				.executeMail(opened)
				.catch((error: unknown) => ({
					state: "rejected" as const,
					detail: `internal: ${error instanceof Error ? error.message : String(error)}`.slice(0, 200),
				}))
				.then((outcome) => {
					this.inFlight.delete(item.id);
					this.record(item.id, outcome.state, outcome.detail);
					this.log(
						`mail ${short(item.id)}: ${outcome.state}${outcome.detail ? ` (${outcome.state === "delivered" ? "session " : ""}${outcome.detail})` : ""}`,
					);
					this.ack(link, item.id, outcome.state, outcome.detail);
				});
		}
	}
}
