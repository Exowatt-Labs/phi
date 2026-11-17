/**
 * Heliograph defaults (contract: ~/src/heliograph/docs/PROTOCOL.md).
 *
 * The root relay URL lives here and nowhere else: the hub asks it for the person's own (personal)
 * distribution and keeps both in relay.json. `phi remote relay urls <url...>` overrides them.
 */

/** Root CloudFront distribution(s) of the Heliograph relay, tried in order. */
export const DEFAULT_RELAY_ROOT_URLS: readonly string[] = ["https://d6dm1uovok59t.cloudfront.net"];

/** Keepalive: each side sends `{t:"hb"}` this often (contract §4.4). */
export const RELAY_HB_INTERVAL_MS = 15_000;
/** No frame for this long and the link is closed (contract §4.4). */
export const RELAY_IDLE_TIMEOUT_MS = 45_000;
/** `hub.welcome` must arrive this long after the socket opens, or the attempt failed. */
export const RELAY_WELCOME_TIMEOUT_MS = 10_000;
/** The WebSocket must open within this long. */
export const RELAY_CONNECT_TIMEOUT_MS = 15_000;
/** Failure backoff: first delay, cap, jitter (contract §4: 0.5 s → 10 s, ±20 %). */
export const RELAY_BACKOFF_MIN_MS = 500;
export const RELAY_BACKOFF_MAX_MS = 10_000;
export const RELAY_BACKOFF_JITTER = 0.2;
/** A `4000 dup` close is retried after this long, at most RELAY_DUP_MAX_PER_MIN times a minute. */
export const RELAY_DUP_RETRY_MS = 250;
export const RELAY_DUP_MAX_PER_MIN = 30;
/** Delay after a `4401` (the relay does not know this hub's secret): retrying fast cannot help. */
export const RELAY_UNAUTHORIZED_RETRY_MS = 60_000;
/** Mail ids are remembered this long (contract §6.2). */
export const MAIL_SEEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** A `GET /v1/people/<person>` lookup gives up after this long. */
export const RELAY_HTTP_TIMEOUT_MS = 5_000;

/** Close codes on the hub link (contract §4). */
export const LINK_CLOSE_DUP = 4000;
export const LINK_CLOSE_UNAUTHORIZED = 4401;

/** Whether `url` is the placeholder shipped before the real root was known. */
export function isPlaceholderRelayUrl(url: string): boolean {
	try {
		return new URL(url).hostname.endsWith(".invalid");
	} catch {
		return true;
	}
}
