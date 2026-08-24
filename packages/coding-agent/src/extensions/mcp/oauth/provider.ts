/**
 * OAuth policy for one HTTP MCP server: which credential to send, and what to do
 * when the server rejects it.
 *
 * The order matters more than any single step. A session that is already
 * authorized sends a cached access token and does nothing else. A session whose
 * token has expired renews it with the stored refresh token — one POST, no
 * browser, no listening socket, which is the property that lets fifteen phi
 * sessions share one login. Only when there is no usable refresh token does the
 * browser flow run, and then exactly one process runs it while the others wait
 * for the tokens it writes.
 *
 * Nothing here logs a token, a code, or a verifier: the only values that reach a
 * message are endpoints, standard OAuth error codes, and file paths.
 */

import { openBrowser } from "../../../utils/open-browser.ts";
import type { RequestOptions } from "../protocol.ts";
import type { Discovery, WwwAuthenticateChallenge } from "./discovery.ts";
import { discoverAuthorizationServer, parseWwwAuthenticate } from "./discovery.ts";
import { refreshTokens, runAuthorizationCodeFlow } from "./flow.ts";
import type { McpOAuthHostIntegration } from "./host.ts";
import { isCredentialRejection, OAuthError } from "./http.ts";
import { acquireLoginLock } from "./lock.ts";
import { CredentialStore, type OAuthClientInfo, type OAuthTokens } from "./store.ts";

/** Renew slightly early so a request does not race its own token expiry. */
const EXPIRY_SKEW_MS = 60_000;

/**
 * RFC 6750 says the `Bearer` auth scheme is matched case-insensitively, but real
 * resource servers disagree: platform-ops issues `"token_type": "bearer"` and
 * then rejects `Authorization: bearer <token>` with 401 while accepting
 * `Bearer`. Echoing the server's own spelling back at it is therefore not safe,
 * so normalize the one scheme we understand and pass anything else through
 * untouched (a DPoP or Basic token_type must not be rewritten to Bearer).
 */
function authScheme(tokenType: string | undefined): string {
	if (!tokenType) return "Bearer";
	return tokenType.toLowerCase() === "bearer" ? "Bearer" : tokenType;
}

export interface OAuthAuthorizerOptions {
	serverUrl: string;
	serverName: string;
	/** Overrides the scope from a registered client or from server metadata. */
	scope?: string;
	/** A pre-registered client, for servers without dynamic registration. */
	clientId?: string;
	clientSecret?: string;
	/** Skip discovery and use this authorization server (issuer or metadata URL). */
	authorizationServer?: string;
	/** False in headless use: refresh silently, never open a browser. */
	interactive: boolean;
	notice?: (message: string, level: "info" | "warning") => void;
	/** Injection points for tests; production uses the platform browser and `~/.mcp-auth`. */
	openBrowser?: (url: string) => void;
	/** Per-session remote callback/browser host; absent keeps local browser behaviour. */
	host?: McpOAuthHostIntegration;
	store?: CredentialStore;
	browserTimeoutMs?: number;
	lockPollIntervalMs?: number;
	lockWaitTimeoutMs?: number;
	now?: () => number;
}

/** What the HTTP transport needs from OAuth, and nothing more. */
export interface McpAuthorizer {
	/** Header value for the next request, or undefined when nothing is cached yet. */
	authorization(options: RequestOptions): Promise<string | undefined>;
	/** Recover from a 401. True when a new credential is available and the request should be retried. */
	handleUnauthorized(challengeHeader: string | undefined, options: RequestOptions): Promise<boolean>;
	/** Why the last recovery failed, for the transport's error message. */
	describeFailure(): string | undefined;
}

export function createOAuthAuthorizer(options: OAuthAuthorizerOptions): McpAuthorizer {
	return new OAuthAuthorizer(options);
}

class OAuthAuthorizer implements McpAuthorizer {
	private readonly options: OAuthAuthorizerOptions;
	private readonly now: () => number;
	private storePromise: Promise<CredentialStore> | undefined;
	private tokensPromise: Promise<OAuthTokens | undefined> | undefined;
	private tokens: OAuthTokens | undefined;
	private discovery: Discovery | undefined;
	private client: OAuthClientInfo | undefined;
	private recovery: Promise<boolean> | undefined;
	private recoveryInteractive = false;
	private sentAccessToken: string | undefined;
	/** Access tokens the server has already rejected, so a re-read cannot readopt them. */
	private readonly rejected = new Set<string>();
	private failure: string | undefined;

	constructor(options: OAuthAuthorizerOptions) {
		this.options = options;
		this.now = options.now ?? Date.now;
	}

	async authorization(options: RequestOptions): Promise<string | undefined> {
		let tokens = await this.cachedTokens();
		if (tokens && this.isExpired(tokens)) {
			// A stored absolute expiry is our own addition, so this is only an
			// optimization: it saves the 401 round trip, and a failure here is not
			// interesting because the 401 path handles it properly.
			await this.recover(undefined, options, "expired").catch(() => undefined);
			tokens = this.tokens;
		}
		if (!tokens) return undefined;
		this.sentAccessToken = tokens.access_token;
		return `${authScheme(tokens.token_type)} ${tokens.access_token}`;
	}

	handleUnauthorized(challengeHeader: string | undefined, options: RequestOptions): Promise<boolean> {
		return this.recover(parseWwwAuthenticate(challengeHeader), options, "unauthorized");
	}

	describeFailure(): string | undefined {
		return this.failure;
	}

	/**
	 * One recovery at a time: concurrent tool calls must not start two logins. A
	 * silent renewal already in flight is awaited first — if it succeeds there is
	 * nothing left to do — but it never suppresses a login the 401 path needs.
	 */
	private recover(
		challenge: WwwAuthenticateChallenge | undefined,
		options: RequestOptions,
		mode: "expired" | "unauthorized",
	): Promise<boolean> {
		const allowInteractive = mode === "unauthorized" && this.options.interactive;
		const existing = this.recovery;
		if (existing && (this.recoveryInteractive || !allowInteractive)) return existing;

		const attempt = (async (): Promise<boolean> => {
			if (existing && (await existing.catch(() => false))) return true;
			return this.runRecovery(challenge, options, mode, allowInteractive);
		})().finally(() => {
			if (this.recovery === attempt) {
				this.recovery = undefined;
				this.recoveryInteractive = false;
			}
		});
		this.recovery = attempt;
		this.recoveryInteractive = allowInteractive;
		return attempt;
	}

	private async runRecovery(
		challenge: WwwAuthenticateChallenge | undefined,
		options: RequestOptions,
		mode: "expired" | "unauthorized",
		allowInteractive: boolean,
	): Promise<boolean> {
		this.failure = undefined;
		const store = await this.store();

		// Another session may have renewed while this request was in flight, in
		// which case there is nothing to do but pick its tokens up. It has to be a
		// live token that is not the one just refused, or this would loop.
		const stored = await store.readTokens();
		if (
			this.adopt(stored, {
				requireDifferentFrom: mode === "unauthorized" ? this.sentAccessToken : undefined,
				requireFresh: true,
			})
		) {
			return true;
		}

		let discovery: Discovery;
		try {
			discovery = await this.ensureDiscovery(challenge, options);
		} catch (error) {
			this.failure = describeOAuthFailure(error);
			return false;
		}

		const client = this.client ?? (await this.ensureClient(store));
		// The refresh token may only exist on disk, when a token this session never
		// held was written by another one.
		const refreshToken = this.tokens?.refresh_token ?? (this.isUsable(stored) ? stored.refresh_token : undefined);
		if (refreshToken && client) {
			try {
				const renewed = await refreshTokens(discovery.metadata, client, refreshToken, discovery.resource, options);
				await this.persistTokens(store, renewed);
				this.options.notice?.(`mcp: ${this.options.serverName} OAuth token renewed.`, "info");
				return true;
			} catch (error) {
				this.failure = describeOAuthFailure(error);
				if (!isCredentialRejection(error)) return false;
				// The refresh token itself is dead, for every session, so drop it
				// rather than making each new session pay for the same rejection.
				await this.discardTokens(store);
			}
		}

		if (!allowInteractive) {
			// The reason is either an explicit `auth.browser: false` or a headless run;
			// both have the same remedy, so name that instead of guessing which it was.
			this.failure =
				this.failure ??
				`${this.options.serverName} needs an OAuth login and this session cannot open a browser. ` +
					`Start phi interactively once to sign in — the stored login then refreshes silently, ` +
					`including in headless runs.`;
			return false;
		}
		return this.login(store, discovery, options);
	}

	/**
	 * Run the browser flow, but only if we win the cross-process lock. Everyone
	 * else waits for the winner's tokens, which is what keeps fifteen concurrent
	 * sessions down to one browser tab.
	 */
	private async login(store: CredentialStore, discovery: Discovery, options: RequestOptions): Promise<boolean> {
		const acquisition = await acquireLoginLock(store.paths, {
			hasTokens: async () => this.isUsable(await store.readTokens()),
			signal: options.signal,
			pollIntervalMs: this.options.lockPollIntervalMs,
			waitTimeoutMs: this.options.lockWaitTimeoutMs,
			now: this.now,
		});

		if (acquisition.kind === "tokens") {
			if (this.adopt(await store.readTokens(), {})) {
				this.options.notice?.(
					`mcp: ${this.options.serverName} reused an OAuth login from another phi session.`,
					"info",
				);
				return true;
			}
			this.failure = `${this.options.serverName} OAuth login completed elsewhere but produced no usable token.`;
			return false;
		}
		if (acquisition.kind === "timeout") {
			this.failure = `${this.options.serverName} is waiting for an OAuth login another phi session started; retry with /reload once it finishes.`;
			return false;
		}

		try {
			// The winner may have finished between the last check and the lock.
			if (this.adopt(await store.readTokens(), {})) return true;

			const result = await runAuthorizationCodeFlow({
				metadata: discovery.metadata,
				client: this.client,
				// An explicit scope wins, then what the protected resource advertises, then
				// the authorization server's own list (applied inside the flow).
				scope: this.options.scope ?? discovery.scopes?.join(" "),
				resource: discovery.resource,
				serverName: this.options.serverName,
				openBrowser: this.options.openBrowser ?? openBrowser,
				host: this.options.host,
				notice: this.options.notice,
				onCallbackPort: (port) => acquisition.holder.publishPort(port),
				signal: options.signal,
				timeoutMs: this.options.browserTimeoutMs,
			});
			this.client = result.client;
			await store.writeClientInfo(result.client).catch(() => undefined);
			await this.persistTokens(store, result.tokens);
			this.options.notice?.(`mcp: ${this.options.serverName} OAuth login complete.`, "info");
			return true;
		} catch (error) {
			this.failure = describeOAuthFailure(error);
			return false;
		} finally {
			await acquisition.holder.release();
		}
	}

	private async ensureDiscovery(
		challenge: WwwAuthenticateChallenge | undefined,
		options: RequestOptions,
	): Promise<Discovery> {
		if (this.discovery) return this.discovery;
		const discovery = await discoverAuthorizationServer(
			{
				serverUrl: this.options.serverUrl,
				challenge,
				authorizationServer: this.options.authorizationServer,
			},
			options,
		);
		this.discovery = discovery;
		return discovery;
	}

	private async ensureClient(store: CredentialStore): Promise<OAuthClientInfo | undefined> {
		if (this.options.clientId) {
			this.client = {
				client_id: this.options.clientId,
				client_secret: this.options.clientSecret,
				scope: this.options.scope,
			};
			return this.client;
		}
		this.client = await store.readClientInfo();
		return this.client;
	}

	private store(): Promise<CredentialStore> {
		if (this.options.store) return Promise.resolve(this.options.store);
		this.storePromise = this.storePromise ?? CredentialStore.open(this.options.serverUrl);
		return this.storePromise;
	}

	private async cachedTokens(): Promise<OAuthTokens | undefined> {
		if (this.tokens) return this.tokens;
		if (!this.tokensPromise) {
			this.tokensPromise = this.store().then((store) => store.readTokens());
		}
		const tokens = await this.tokensPromise;
		if (!this.tokens && this.isUsable(tokens)) this.tokens = tokens;
		return this.tokens;
	}

	private async persistTokens(store: CredentialStore, tokens: OAuthTokens): Promise<void> {
		this.tokens = tokens;
		this.rejected.delete(tokens.access_token);
		this.failure = undefined;
		// A cache write failure costs a re-login later; it must not fail the session.
		await store.writeTokens(tokens).catch(() => {
			this.options.notice?.(`mcp: ${this.options.serverName} OAuth tokens could not be cached.`, "warning");
		});
	}

	private async discardTokens(store: CredentialStore): Promise<void> {
		if (this.tokens) this.rejected.add(this.tokens.access_token);
		this.tokens = undefined;
		this.tokensPromise = Promise.resolve(undefined);
		await store.discardTokens();
	}

	/** Take tokens found on disk when they are usable and not the ones just refused. */
	private adopt(
		tokens: OAuthTokens | undefined,
		constraints: { requireDifferentFrom?: string; requireFresh?: boolean },
	): boolean {
		if (!this.isUsable(tokens)) return false;
		if (constraints.requireDifferentFrom && tokens.access_token === constraints.requireDifferentFrom) return false;
		if (constraints.requireFresh && this.isExpired(tokens)) return false;
		this.tokens = tokens;
		this.tokensPromise = Promise.resolve(tokens);
		this.failure = undefined;
		return true;
	}

	private isUsable(tokens: OAuthTokens | undefined): tokens is OAuthTokens {
		if (!tokens?.access_token) return false;
		return !this.rejected.has(tokens.access_token);
	}

	private isExpired(tokens: OAuthTokens): boolean {
		return tokens.expires_at !== undefined && this.now() >= tokens.expires_at - EXPIRY_SKEW_MS;
	}
}

function describeOAuthFailure(error: unknown): string {
	return error instanceof OAuthError ? error.message : "OAuth recovery failed.";
}

export { OAuthError };
