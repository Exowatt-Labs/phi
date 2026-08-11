/**
 * The small HTTP surface the OAuth code shares: one fetch wrapper with the
 * transport's timeout semantics, endpoint validation, and an error type whose
 * messages are safe to show a user.
 *
 * Every URL used here (authorization server, token endpoint, registration
 * endpoint) is discovered from a remote document, so each one is validated
 * before it is fetched or handed to a browser: TLS, or plain HTTP only on
 * loopback, which is what a local test server and a callback URL need.
 */

import { errorMessage, safeJsonParse } from "../json.ts";
import { type RequestOptions, withTimeout } from "../protocol.ts";

/** An OAuth step failed. Messages are written for a user and never carry secrets. */
export class OAuthError extends Error {
	/**
	 * HTTP status when the authorization server answered. It decides whether a
	 * cached credential is dead (4xx) or merely unreachable (network, 5xx), which
	 * is the difference between re-authorising and leaving a working login alone.
	 */
	readonly status: number | undefined;

	constructor(message: string, status?: number) {
		super(message);
		this.name = "OAuthError";
		this.status = status;
	}
}

/** True when the authorization server rejected the credential itself. */
export function isCredentialRejection(error: unknown): boolean {
	if (!(error instanceof OAuthError) || error.status === undefined) return false;
	return error.status >= 400 && error.status < 500;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function isLoopbackHost(host: string): boolean {
	return LOOPBACK_HOSTS.has(host.toLowerCase());
}

/** https anywhere, http only on loopback. */
export function isSafeEndpoint(url: string): boolean {
	try {
		const parsed = new URL(url);
		if (parsed.protocol === "https:") return true;
		return parsed.protocol === "http:" && isLoopbackHost(parsed.hostname);
	} catch {
		return false;
	}
}

export function assertSafeEndpoint(url: string, label: string): string {
	if (!isSafeEndpoint(url)) {
		throw new OAuthError(`${label} is not an https URL: ${url}`);
	}
	return url;
}

export async function oauthFetch(url: string, init: RequestInit, options: RequestOptions): Promise<Response> {
	const { signal, timedOut } = withTimeout(options);
	try {
		return await fetch(url, { ...init, signal });
	} catch (error) {
		if (options.signal?.aborted) throw new OAuthError(`OAuth request to ${url} was cancelled.`);
		if (timedOut()) throw new OAuthError(`${url} did not respond within ${options.timeoutMs}ms.`);
		throw new OAuthError(`Could not reach ${url} (${errorMessage(error)}).`);
	}
}

/** Read a JSON document, or undefined when the endpoint answers with anything else. */
export async function fetchJsonDocument(
	url: string,
	options: RequestOptions,
): Promise<Record<string, unknown> | undefined> {
	const response = await oauthFetch(url, { headers: { Accept: "application/json" } }, options);
	if (!response.ok) {
		await response.body?.cancel().catch(() => undefined);
		return undefined;
	}
	const payload = safeJsonParse(await response.text());
	if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;
	return payload as Record<string, unknown>;
}
