/**
 * Anthropic OAuth flow (Claude Pro/Max)
 *
 * NOTE: This module uses Node.js http.createServer for the OAuth callback server.
 * It is only intended for CLI use, not browser environments.
 */

import type { Server } from "node:http";
import { getProviderEnvValue } from "../../utils/provider-env.ts";
import { OAuthTokenError } from "../errors.ts";
import type { OAuthAuth, OAuthCredential, ProviderAuthInteraction } from "../types.ts";
import { oauthErrorHtml, oauthSuccessHtml } from "./oauth-page.ts";
import { generatePKCE } from "./pkce.ts";

type CallbackServerInfo = {
	server: Server;
	redirectUri: string;
	cancelWait: () => void;
	waitForCode: () => Promise<{ code: string; state: string } | null>;
};

type NodeApis = {
	createServer: typeof import("node:http").createServer;
};

let nodeApis: NodeApis | null = null;
let nodeApisPromise: Promise<NodeApis> | null = null;

const decode = (s: string) => atob(s);
const CLIENT_ID = decode("OWQxYzI1MGEtZTYxYi00NGQ5LTg4ZWQtNTk0NGQxOTYyZjVl");
const AUTHORIZE_URL = "https://claude.ai/oauth/authorize";
const TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
const CALLBACK_HOST = getProviderEnvValue("PI_OAUTH_CALLBACK_HOST") || "127.0.0.1";
const CALLBACK_PORT = 53692;
const CALLBACK_PATH = "/callback";
const REDIRECT_URI = `http://localhost:${CALLBACK_PORT}${CALLBACK_PATH}`;
/** Claude Code's manual flow: the browser lands on a page that shows `code#state` to paste back. */
const MANUAL_REDIRECT_URI = "https://platform.claude.com/oauth/code/callback";
const SCOPES =
	"org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";
async function getNodeApis(): Promise<NodeApis> {
	if (nodeApis) return nodeApis;
	if (!nodeApisPromise) {
		if (typeof process === "undefined" || (!process.versions?.node && !process.versions?.bun)) {
			throw new Error("Anthropic OAuth is only available in Node.js environments");
		}
		nodeApisPromise = import("node:http").then((httpModule) => ({
			createServer: httpModule.createServer,
		}));
	}
	nodeApis = await nodeApisPromise;
	return nodeApis;
}

type ParsedAuthorizationInput = { code?: string; state?: string; redirectUri: string };

function parseAuthorizationInput(input: string): ParsedAuthorizationInput {
	// Codes and URLs never contain whitespace; a URL copied out of a wrapped terminal line does.
	const value = input.replace(/\s+/g, "");
	if (!value) return { redirectUri: MANUAL_REDIRECT_URI };

	try {
		const url = new URL(value);
		const isLocalCallback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
		return {
			code: url.searchParams.get("code") ?? undefined,
			state: url.searchParams.get("state") ?? undefined,
			redirectUri: isLocalCallback ? REDIRECT_URI : MANUAL_REDIRECT_URI,
		};
	} catch {
		// not a URL
	}

	if (value.includes("#")) {
		const [code, state] = value.split("#", 2);
		return { code, state, redirectUri: MANUAL_REDIRECT_URI };
	}

	if (value.includes("code=")) {
		const params = new URLSearchParams(value);
		return {
			code: params.get("code") ?? undefined,
			state: params.get("state") ?? undefined,
			redirectUri: MANUAL_REDIRECT_URI,
		};
	}

	return { code: value, redirectUri: MANUAL_REDIRECT_URI };
}

/** Token transport failures may carry response data in messages, stacks, or causes. */
function formatTokenRequestError(error: unknown): string {
	if (error instanceof OAuthTokenError) {
		const code = OAUTH_ERROR_CODES.has(error.oauthErrorCode) ? error.oauthErrorCode : "token_endpoint_error";
		const status = Number.isInteger(error.status) && error.status >= 100 && error.status <= 599 ? error.status : 0;
		return `OAuth token request failed. status=${status}; url=${TOKEN_URL}; error=${code}`;
	}
	if (error instanceof Error && ["AbortError", "TimeoutError", "TypeError"].includes(error.name)) {
		return `OAuth token endpoint request failed (${error.name})`;
	}
	return "OAuth token endpoint request failed";
}

async function startCallbackServer(expectedState: string): Promise<CallbackServerInfo> {
	const { createServer } = await getNodeApis();

	return new Promise((resolve, reject) => {
		let settleWait: ((value: { code: string; state: string } | null) => void) | undefined;
		const waitForCodePromise = new Promise<{ code: string; state: string } | null>((resolveWait) => {
			let settled = false;
			settleWait = (value) => {
				if (settled) return;
				settled = true;
				resolveWait(value);
			};
		});

		const server = createServer((req, res) => {
			try {
				const url = new URL(req.url || "", "http://localhost");
				if (url.pathname !== CALLBACK_PATH) {
					res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
					res.end(oauthErrorHtml("Callback route not found."));
					return;
				}

				const code = url.searchParams.get("code");
				const state = url.searchParams.get("state");
				const error = url.searchParams.get("error");

				if (error) {
					res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
					res.end(oauthErrorHtml("Anthropic authentication did not complete.", `Error: ${error}`));
					return;
				}

				if (!code || !state) {
					res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
					res.end(oauthErrorHtml("Missing code or state parameter."));
					return;
				}

				if (state !== expectedState) {
					res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
					res.end(oauthErrorHtml("State mismatch."));
					return;
				}

				res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
				res.end(oauthSuccessHtml("Anthropic authentication completed. You can close this window."));
				settleWait?.({ code, state });
			} catch {
				res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
				res.end("Internal error");
			}
		});

		server.on("error", (err) => {
			reject(err);
		});

		server.listen(CALLBACK_PORT, CALLBACK_HOST, () => {
			resolve({
				server,
				redirectUri: REDIRECT_URI,
				cancelWait: () => {
					settleWait?.(null);
				},
				waitForCode: () => waitForCodePromise,
			});
		});
	});
}

const OAUTH_ERROR_CODES = new Set([
	"invalid_request",
	"invalid_client",
	"invalid_grant",
	"unauthorized_client",
	"unsupported_grant_type",
	"invalid_scope",
	"access_denied",
	"server_error",
	"temporarily_unavailable",
]);

async function postJson(url: string, body: Record<string, string | number>, signal: AbortSignal): Promise<string> {
	let response: Response;
	try {
		response = await fetch(url, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json",
			},
			body: JSON.stringify(body),
			signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
		});
	} catch (error) {
		// A custom fetch may reject with a response, token body, or crafted Error.
		const kind =
			error instanceof Error && ["AbortError", "TimeoutError", "TypeError"].includes(error.name)
				? ` (${error.name})`
				: "";
		throw new Error(`OAuth token endpoint request failed${kind}. url=${url}`);
	}

	const responseBody = await response.text();

	if (!response.ok) {
		let oauthErrorCode = "token_endpoint_error";
		try {
			const parsed = JSON.parse(responseBody) as { error?: unknown };
			if (typeof parsed.error === "string" && OAUTH_ERROR_CODES.has(parsed.error)) {
				oauthErrorCode = parsed.error;
			}
		} catch {
			// The status and endpoint are enough; token response bodies are secret-bearing.
		}
		throw new OAuthTokenError(oauthErrorCode, response.status, url);
	}

	return responseBody;
}

type AnthropicTokenResponse = {
	access_token: string;
	refresh_token: string;
	expires_in: number;
	scope?: string;
};

function parseTokenResponse(responseBody: string, operation: "exchange" | "refresh"): AnthropicTokenResponse {
	let parsed: unknown;
	try {
		parsed = JSON.parse(responseBody);
	} catch {
		// JSON.parse errors can include response bytes; never retain them as a cause.
		throw new Error(`Anthropic token ${operation} returned invalid JSON. url=${TOKEN_URL}`);
	}
	if (
		typeof parsed !== "object" ||
		parsed === null ||
		typeof (parsed as Record<string, unknown>).access_token !== "string" ||
		!(parsed as Record<string, unknown>).access_token ||
		typeof (parsed as Record<string, unknown>).refresh_token !== "string" ||
		!(parsed as Record<string, unknown>).refresh_token ||
		typeof (parsed as Record<string, unknown>).expires_in !== "number" ||
		!Number.isFinite((parsed as Record<string, unknown>).expires_in) ||
		((parsed as Record<string, unknown>).expires_in as number) <= 0
	) {
		throw new Error(`Anthropic token ${operation} returned an invalid token response. url=${TOKEN_URL}`);
	}
	return parsed as AnthropicTokenResponse;
}

async function exchangeAuthorizationCode(
	code: string,
	state: string,
	verifier: string,
	redirectUri: string,
	signal: AbortSignal,
): Promise<OAuthCredential> {
	let responseBody: string;
	try {
		responseBody = await postJson(
			TOKEN_URL,
			{
				grant_type: "authorization_code",
				client_id: CLIENT_ID,
				code,
				state,
				redirect_uri: redirectUri,
				code_verifier: verifier,
			},
			signal,
		);
	} catch (error) {
		throw new Error(
			`Token exchange request failed. url=${TOKEN_URL}; redirect_uri=${redirectUri}; response_type=authorization_code; details=${formatTokenRequestError(error)}`,
		);
	}

	const tokenData = parseTokenResponse(responseBody, "exchange");

	return {
		type: "oauth",
		refresh: tokenData.refresh_token,
		access: tokenData.access_token,
		expires: Date.now() + tokenData.expires_in * 1000 - 5 * 60 * 1000,
	};
}

async function loginAnthropic(interaction: ProviderAuthInteraction): Promise<OAuthCredential> {
	const { verifier, challenge } = await generatePKCE();
	// The callback server only makes the same-machine browser path automatic. If the port is taken
	// (another login in flight), fall back to the paste-the-code flow instead of failing.
	const server = await startCallbackServer(verifier).catch(() => undefined);
	const manualAbort = new AbortController();
	const onAbort = () => server?.cancelWait();
	interaction.signal.addEventListener("abort", onAbort, { once: true });
	if (interaction.signal.aborted) onAbort();
	let code: string | undefined;
	let state: string | undefined;
	let redirectUri = REDIRECT_URI;
	let manualInput: string | undefined;
	let manualError: Error | undefined;

	const buildAuthUrl = (redirect: string) =>
		`${AUTHORIZE_URL}?${new URLSearchParams({
			code: "true",
			client_id: CLIENT_ID,
			response_type: "code",
			redirect_uri: redirect,
			scope: SCOPES,
			code_challenge: challenge,
			code_challenge_method: "S256",
			state: verifier,
		}).toString()}`;

	const applyManualInput = (input: string) => {
		const parsed = parseAuthorizationInput(input);
		if (parsed.state && parsed.state !== verifier) throw new Error("OAuth state mismatch");
		code = parsed.code;
		state = parsed.state ?? verifier;
		redirectUri = parsed.redirectUri;
	};

	try {
		const manualUrl = buildAuthUrl(MANUAL_REDIRECT_URI);
		interaction.notify({
			type: "auth_url",
			url: server ? buildAuthUrl(REDIRECT_URI) : manualUrl,
			copyUrl: manualUrl,
			instructions: "Finish login in the browser. If it shows a code, paste it below.",
		});

		const manualPromise = interaction
			.prompt({
				type: "manual_code",
				message: "Paste the authorization code here:",
				placeholder: "code#state",
				signal: manualAbort.signal,
			})
			.then((input) => {
				manualInput = input;
				server?.cancelWait();
			})
			.catch((error) => {
				manualError = error instanceof Error ? error : new Error(String(error));
				server?.cancelWait();
			});

		const result = server ? await server.waitForCode() : null;
		if (!server) await manualPromise;
		if (manualError) throw manualError;
		if (result?.code) {
			code = result.code;
			state = result.state;
			redirectUri = REDIRECT_URI;
		} else if (manualInput) {
			applyManualInput(manualInput);
		}

		if (!code) {
			await manualPromise;
			if (manualError) throw manualError;
			if (manualInput) applyManualInput(manualInput);
		}

		if (!code) throw new Error("Missing authorization code");
		if (!state) throw new Error("Missing OAuth state");
		interaction.notify({ type: "progress", message: "Exchanging authorization code for tokens..." });
		return exchangeAuthorizationCode(code, state, verifier, redirectUri, interaction.signal);
	} finally {
		interaction.signal.removeEventListener("abort", onAbort);
		manualAbort.abort();
		server?.server.close();
	}
}

/**
 * Refresh Anthropic OAuth token
 */
async function refreshAnthropicToken(refreshToken: string, signal: AbortSignal): Promise<OAuthCredential> {
	let responseBody: string;
	try {
		responseBody = await postJson(
			TOKEN_URL,
			{
				grant_type: "refresh_token",
				client_id: CLIENT_ID,
				refresh_token: refreshToken,
			},
			signal,
		);
	} catch (error) {
		if (error instanceof OAuthTokenError) throw error;
		throw new Error(
			`Anthropic token refresh request failed. url=${TOKEN_URL}; details=${formatTokenRequestError(error)}`,
		);
	}

	const data = parseTokenResponse(responseBody, "refresh");

	return {
		type: "oauth",
		refresh: data.refresh_token,
		access: data.access_token,
		expires: Date.now() + data.expires_in * 1000 - 5 * 60 * 1000,
	};
}

export const anthropicOAuth: OAuthAuth = {
	name: "Anthropic (Claude Pro/Max)",
	isSubscription: true,
	login: loginAnthropic,
	refresh: (credential, signal) => refreshAnthropicToken(credential.refresh, signal),

	async toAuth(credential) {
		return { apiKey: credential.access };
	},
};
