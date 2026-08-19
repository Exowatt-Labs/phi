/**
 * Talking to the authorization server: the token endpoint (both grants), dynamic
 * client registration, and the authorization-code + PKCE browser flow.
 *
 * The browser flow is the fallback path, never the hot one. It is the only place
 * in the OAuth implementation that binds a socket, and it binds an EPHEMERAL one
 * (`listen(0)`) rather than a port derived from the server URL: a deterministic
 * port is what makes several sessions collide, and an unhandled `EADDRINUSE`
 * event is what turns that collision into a crashed process. Here the listen
 * error is awaited, and a port that cannot be bound degrades to registering a
 * fresh client instead of failing the session.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type RequestListener, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { asRecord, readNumber, readString, safeJsonParse } from "../json.ts";
import type { RequestOptions } from "../protocol.ts";
import type { AuthorizationServerMetadata } from "./discovery.ts";
import { requireAuthorizationEndpoint } from "./discovery.ts";
import { assertSafeEndpoint, isLoopbackHost, OAuthError, oauthFetch } from "./http.ts";
import type { OAuthClientInfo, OAuthTokens } from "./store.ts";

/** The path mcp-remote registers, kept identical so its clients stay reusable. */
export const CALLBACK_PATH = "/oauth/callback";

/** How long a user gets to finish a login in the browser. */
export const DEFAULT_BROWSER_FLOW_TIMEOUT_MS = 5 * 60_000;

/** Network steps of the flow are quick; only the human is slow. */
const TOKEN_REQUEST_TIMEOUT_MS = 30_000;

const CLIENT_NAME = "phi";

export interface TokenExchangeResult {
	tokens: OAuthTokens;
	client: OAuthClientInfo;
}

/**
 * POST the token endpoint. Client authentication follows the server's advertised
 * methods, defaulting to `client_secret_post`, which is what dynamic
 * registration hands out in practice.
 */
export async function requestTokens(
	metadata: AuthorizationServerMetadata,
	client: OAuthClientInfo,
	form: URLSearchParams,
	options: RequestOptions,
): Promise<OAuthTokens> {
	const endpoint = assertSafeEndpoint(metadata.token_endpoint, "token_endpoint");
	const headers: Record<string, string> = {
		"Content-Type": "application/x-www-form-urlencoded",
		Accept: "application/json",
	};
	const body = new URLSearchParams(form);
	body.set("client_id", client.client_id);
	if (client.client_secret) {
		if (usesBasicAuth(metadata)) {
			const credentials = `${encodeURIComponent(client.client_id)}:${encodeURIComponent(client.client_secret)}`;
			headers.Authorization = `Basic ${Buffer.from(credentials).toString("base64")}`;
		} else {
			body.set("client_secret", client.client_secret);
		}
	}

	const response = await oauthFetch(endpoint, { method: "POST", headers, body: body.toString() }, options);
	const text = await response.text().catch(() => "");
	if (!response.ok) {
		throw new OAuthError(
			`${endpoint} rejected the token request (HTTP ${response.status}${describeError(text)}).`,
			response.status,
		);
	}
	return parseTokens(text);
}

export async function refreshTokens(
	metadata: AuthorizationServerMetadata,
	client: OAuthClientInfo,
	refreshToken: string,
	resource: string | undefined,
	options: RequestOptions,
): Promise<OAuthTokens> {
	const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken });
	if (client.scope) form.set("scope", client.scope);
	// The renewed token has to be scoped to the same resource as the original, or a
	// server that issues audience-bound tokens hands back one this server refuses.
	if (resource) form.set("resource", resource);
	const tokens = await requestTokens(metadata, client, form, options);
	// Non-rotating servers omit the refresh token; rotating ones replace it. Keep
	// whichever we now hold rather than assuming either behaviour.
	return { ...tokens, refresh_token: tokens.refresh_token ?? refreshToken };
}

export async function registerClient(
	metadata: AuthorizationServerMetadata,
	request: { redirectUri: string; scope?: string },
	options: RequestOptions,
): Promise<OAuthClientInfo> {
	if (!metadata.registration_endpoint) {
		throw new OAuthError(
			"This server has no OAuth client for phi yet and its authorization server does not support dynamic client registration. Set auth.clientId in mcp.json.",
		);
	}
	const endpoint = assertSafeEndpoint(metadata.registration_endpoint, "registration_endpoint");
	const payload: Record<string, unknown> = {
		client_name: CLIENT_NAME,
		redirect_uris: [request.redirectUri],
		grant_types: ["authorization_code", "refresh_token"],
		response_types: ["code"],
	};
	if (request.scope) payload.scope = request.scope;

	const response = await oauthFetch(
		endpoint,
		{
			method: "POST",
			headers: { "Content-Type": "application/json", Accept: "application/json" },
			body: JSON.stringify(payload),
		},
		options,
	);
	const text = await response.text().catch(() => "");
	if (!response.ok) {
		throw new OAuthError(
			`${endpoint} refused client registration (HTTP ${response.status}${describeError(text)}).`,
			response.status,
		);
	}
	const record = asRecord(safeJsonParse(text));
	const clientId = readString(record, "client_id");
	if (!clientId) throw new OAuthError(`${endpoint} returned no client_id.`);
	return {
		client_id: clientId,
		client_secret: readString(record, "client_secret"),
		redirect_uris: [request.redirectUri],
		scope: readString(record, "scope") ?? request.scope,
	};
}

export interface BrowserFlowOptions {
	metadata: AuthorizationServerMetadata;
	/** A client from disk or from `mcp.json`; absent means register a new one. */
	client?: OAuthClientInfo;
	scope?: string;
	/** RFC 8707 resource indicator, when the server published one to name. */
	resource?: string;
	serverName: string;
	openBrowser: (url: string) => void;
	notice?: (message: string, level: "info" | "warning") => void;
	/** Called once the callback socket is up, so the login lock can publish the port. */
	onCallbackPort?: (port: number) => void | Promise<void>;
	signal?: AbortSignal;
	timeoutMs?: number;
}

export async function runAuthorizationCodeFlow(options: BrowserFlowOptions): Promise<TokenExchangeResult> {
	const authorizationEndpoint = requireAuthorizationEndpoint(options.metadata);
	const requestOptions: RequestOptions = { signal: options.signal, timeoutMs: TOKEN_REQUEST_TIMEOUT_MS };

	// A cached client can only be reused on the exact redirect URI it registered,
	// so try that port first and fall back to an ephemeral one plus a fresh
	// registration. A busy port must never be fatal, and never a crash.
	const registered = registeredCallback(options.client);
	let listener = await startCallbackServer(registered?.port ?? 0).catch((error: unknown) => {
		if (!registered) throw error;
		return undefined;
	});
	let client = options.client;
	let redirectUri = registered?.uri ?? "";
	if (!listener) {
		listener = await startCallbackServer(0);
		client = undefined;
		options.notice?.(
			`mcp: ${options.serverName} OAuth callback port ${registered?.port} is in use; registering a new client on port ${listener.port}.`,
			"info",
		);
	}
	if (!client || !redirectUri) redirectUri = `http://localhost:${listener.port}${CALLBACK_PATH}`;

	try {
		await options.onCallbackPort?.(listener.port);
		const scope = options.scope ?? client?.scope ?? options.metadata.scopes_supported?.join(" ");
		if (!client) client = await registerClient(options.metadata, { redirectUri, scope }, requestOptions);

		const verifier = base64Url(randomBytes(32));
		const state = base64Url(randomBytes(16));
		const authorizeUrl = new URL(authorizationEndpoint);
		authorizeUrl.searchParams.set("response_type", "code");
		authorizeUrl.searchParams.set("client_id", client.client_id);
		authorizeUrl.searchParams.set("redirect_uri", redirectUri);
		authorizeUrl.searchParams.set("code_challenge", base64Url(createHash("sha256").update(verifier).digest()));
		authorizeUrl.searchParams.set("code_challenge_method", "S256");
		authorizeUrl.searchParams.set("state", state);
		const effectiveScope = scope ?? client.scope;
		if (effectiveScope) authorizeUrl.searchParams.set("scope", effectiveScope);
		// Monday rejects an authorization request with no `resource` outright, so this
		// is load-bearing rather than advisory wherever a resource document exists.
		if (options.resource) authorizeUrl.searchParams.set("resource", options.resource);

		const target = authorizeUrl.toString();
		options.notice?.(
			`mcp: ${options.serverName} needs an OAuth login — opening ${authorizationEndpoint} in your browser.`,
			"warning",
		);
		options.openBrowser(target);

		const code = await listener.waitForCode(state, {
			signal: options.signal,
			timeoutMs: options.timeoutMs ?? DEFAULT_BROWSER_FLOW_TIMEOUT_MS,
		});
		const tokens = await requestTokens(
			options.metadata,
			client,
			new URLSearchParams({
				grant_type: "authorization_code",
				code,
				redirect_uri: redirectUri,
				code_verifier: verifier,
				...(options.resource ? { resource: options.resource } : {}),
			}),
			requestOptions,
		);
		return { tokens, client };
	} finally {
		await listener.close();
	}
}

interface CallbackListener {
	port: number;
	waitForCode(state: string, options: { signal?: AbortSignal; timeoutMs: number }): Promise<string>;
	close(): Promise<void>;
}

/**
 * Bind the callback server. `listen` reports `EADDRINUSE` as an event, so the
 * error listener is attached before listening and the promise rejects instead of
 * taking the process down — the failure mode that makes concurrent mcp-remote
 * startups crash.
 *
 * Both loopback stacks are bound on the same port when possible, because the
 * redirect URI says `localhost` and which family that resolves to is the
 * browser's decision, not ours.
 */
async function startCallbackServer(port: number): Promise<CallbackListener> {
	const pending: Array<{ resolve: (value: { code: string; state: string }) => void }> = [];
	let received: { code: string; state: string } | undefined;
	let failure: string | undefined;

	const handle: RequestListener = (request, response) => {
		const url = new URL(request.url ?? "/", "http://localhost");
		if (url.pathname !== CALLBACK_PATH) {
			response.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
			return;
		}
		const error = url.searchParams.get("error");
		const code = url.searchParams.get("code");
		const state = url.searchParams.get("state") ?? "";
		if (error) {
			// The description is the server's own text; it never contains our secrets.
			failure = url.searchParams.get("error_description") ?? error;
			respondHtml(response, 400, "Login failed", "You can close this tab and check phi for details.");
		} else if (!code) {
			respondHtml(response, 400, "Login failed", "The authorization server returned no code.");
			failure = "the authorization server returned no code";
		} else {
			respondHtml(response, 200, "Login complete", "You can close this tab and return to phi.");
			received = { code, state };
		}
		for (const waiter of pending.splice(0)) waiter.resolve(received ?? { code: "", state: "" });
	};

	const primary = createServer(handle);
	await listen(primary, port, "127.0.0.1");
	const address = primary.address() as AddressInfo | null;
	if (!address) {
		primary.close();
		throw new OAuthError("The local OAuth callback server reported no address.");
	}

	const servers = [primary];
	const secondary = createServer(handle);
	// Best effort: a host without IPv6, or with something already on ::1, simply
	// keeps the IPv4 listener.
	if (
		await listen(secondary, address.port, "::1").then(
			() => true,
			() => false,
		)
	)
		servers.push(secondary);
	else secondary.close();

	return {
		port: address.port,
		async waitForCode(expectedState, waitOptions): Promise<string> {
			const result =
				received ??
				(await new Promise<{ code: string; state: string }>((resolve, reject) => {
					const timer = setTimeout(() => {
						cleanup();
						reject(new OAuthError("Timed out waiting for the browser to complete the OAuth login."));
					}, waitOptions.timeoutMs);
					const onAbort = (): void => {
						cleanup();
						reject(new OAuthError("The OAuth login was cancelled."));
					};
					const waiter = {
						resolve: (value: { code: string; state: string }) => {
							cleanup();
							resolve(value);
						},
					};
					const cleanup = (): void => {
						clearTimeout(timer);
						waitOptions.signal?.removeEventListener("abort", onAbort);
						const index = pending.indexOf(waiter);
						if (index >= 0) pending.splice(index, 1);
					};
					if (waitOptions.signal?.aborted) {
						onAbort();
						return;
					}
					waitOptions.signal?.addEventListener("abort", onAbort, { once: true });
					pending.push(waiter);
				}));
			if (failure) throw new OAuthError(`The authorization server refused the login: ${failure}`);
			if (!result.code) throw new OAuthError("The OAuth login did not return an authorization code.");
			if (!statesMatch(result.state, expectedState)) {
				throw new OAuthError("The OAuth callback carried the wrong state parameter; the login was discarded.");
			}
			return result.code;
		},
		async close(): Promise<void> {
			await Promise.all(
				servers.map(
					(server) =>
						new Promise<void>((resolve) => {
							server.close(() => resolve());
							// Liveness probes leave idle sockets behind; do not wait for them.
							server.closeAllConnections?.();
						}),
				),
			);
		},
	};
}

function listen(server: Server, port: number, host: string): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		const onError = (error: unknown): void => {
			server.removeListener("listening", onListening);
			reject(new OAuthError(`Could not open a local OAuth callback port (${(error as Error).message}).`));
		};
		const onListening = (): void => {
			server.removeListener("error", onError);
			// Late socket errors (a browser hanging up mid-request, a liveness probe
			// disconnecting) must not become unhandled events either.
			server.on("error", () => undefined);
			server.on("clientError", (_error, socket) => socket.destroy());
			resolve();
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(port, host);
	});
}

function respondHtml(response: ServerResponse, status: number, title: string, detail: string): void {
	response
		.writeHead(status, { "Content-Type": "text/html; charset=utf-8" })
		.end(`<!doctype html><title>${title}</title><h1>${title}</h1><p>${detail}</p>`);
}

/** The registered loopback callback, when a cached client pinned one. */
function registeredCallback(client: OAuthClientInfo | undefined): { uri: string; port: number } | undefined {
	for (const uri of client?.redirect_uris ?? []) {
		try {
			const parsed = new URL(uri);
			if (!isLoopbackHost(parsed.hostname) || !parsed.port) continue;
			return { uri, port: Number.parseInt(parsed.port, 10) };
		} catch {
			// A malformed registered URI just means we cannot reuse it.
		}
	}
	return undefined;
}

function usesBasicAuth(metadata: AuthorizationServerMetadata): boolean {
	const methods = metadata.token_endpoint_auth_methods_supported;
	if (!methods) return false;
	return methods.includes("client_secret_basic") && !methods.includes("client_secret_post");
}

function parseTokens(text: string): OAuthTokens {
	const record = asRecord(safeJsonParse(text));
	const accessToken = readString(record, "access_token");
	if (!accessToken) throw new OAuthError("The token endpoint returned no access_token.");
	const expiresIn = readNumber(record, "expires_in");
	return {
		access_token: accessToken,
		token_type: readString(record, "token_type") ?? "Bearer",
		refresh_token: readString(record, "refresh_token"),
		expires_in: expiresIn,
		expires_at: expiresIn !== undefined ? Date.now() + expiresIn * 1000 : undefined,
		scope: readString(record, "scope"),
	};
}

/**
 * Only the standard error fields are quoted back. A token endpoint body is never
 * echoed wholesale: it can contain credentials, and an error message ends up in
 * logs and in the model's context.
 */
function describeError(text: string): string {
	const record = asRecord(safeJsonParse(text));
	const code = readString(record, "error");
	const description = readString(record, "error_description");
	if (!code && !description) return "";
	return `: ${[code, description].filter(Boolean).join(" — ").slice(0, 200)}`;
}

function statesMatch(actual: string, expected: string): boolean {
	const left = Buffer.from(actual);
	const right = Buffer.from(expected);
	return left.length === right.length && timingSafeEqual(left, right);
}

function base64Url(bytes: Buffer): string {
	return bytes.toString("base64url");
}
