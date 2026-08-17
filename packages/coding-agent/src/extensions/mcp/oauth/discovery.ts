/**
 * Finding the authorization server behind a 401.
 *
 * The MCP spec routes discovery through `WWW-Authenticate: Bearer
 * resource_metadata="…"` and `/.well-known/oauth-protected-resource`, but real
 * servers in our fleet answer 404 there, so that step is strictly best effort.
 * What does work everywhere is authorization-server metadata (RFC 8414) at the
 * server's origin, so that is tried first and the spec's other locations are
 * tried after it.
 */

import { asArray, asRecord, readString } from "../json.ts";
import type { RequestOptions } from "../protocol.ts";
import { assertSafeEndpoint, fetchJsonDocument, isSafeEndpoint, OAuthError } from "./http.ts";

export interface AuthorizationServerMetadata {
	issuer?: string;
	authorization_endpoint?: string;
	token_endpoint: string;
	registration_endpoint?: string;
	scopes_supported?: string[];
	token_endpoint_auth_methods_supported?: string[];
	code_challenge_methods_supported?: string[];
	/** True when nothing was discoverable and the spec's default paths were assumed. */
	assumed?: boolean;
}

export interface WwwAuthenticateChallenge {
	scheme: string;
	params: Record<string, string>;
}

/**
 * Pull the quoted parameters out of a `WWW-Authenticate` header. Only the
 * parameters matter here (`resource_metadata`, `scope`, `error`), so the parse
 * stays deliberately simple rather than implementing RFC 9110 in full.
 */
export function parseWwwAuthenticate(header: string | undefined): WwwAuthenticateChallenge | undefined {
	if (!header) return undefined;
	const scheme = header.trim().split(/[\s,]+/, 1)[0] ?? "";
	if (!scheme) return undefined;
	const params: Record<string, string> = {};
	for (const match of header.matchAll(/([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(?:"([^"]*)"|([^\s,]+))/g)) {
		const name = match[1]?.toLowerCase();
		const value = match[2] ?? match[3];
		if (name && value !== undefined) params[name] = value;
	}
	return { scheme: scheme.toLowerCase(), params };
}

export interface DiscoveryInput {
	serverUrl: string;
	/** The challenge that triggered discovery, when there was one. */
	challenge?: WwwAuthenticateChallenge;
	/** From `mcp.json`, for a server whose authorization server cannot be discovered. */
	authorizationServer?: string;
}

export async function discoverAuthorizationServer(
	input: DiscoveryInput,
	options: RequestOptions,
): Promise<AuthorizationServerMetadata> {
	for (const candidate of await metadataCandidates(input, options)) {
		const document = await fetchJsonDocument(candidate, options).catch(() => undefined);
		const metadata = parseMetadata(document);
		if (metadata) return metadata;
	}

	// Servers older than RFC 8414 publish nothing; the MCP spec's fallback is the
	// origin's default endpoints. Same origin as the server that challenged us.
	const origin = new URL(input.serverUrl).origin;
	const token = `${origin}/token`;
	if (!isSafeEndpoint(token)) {
		throw new OAuthError(`No OAuth metadata for ${input.serverUrl} and its origin is not https.`);
	}
	return {
		issuer: origin,
		authorization_endpoint: `${origin}/authorize`,
		token_endpoint: token,
		registration_endpoint: `${origin}/register`,
		assumed: true,
	};
}

async function metadataCandidates(input: DiscoveryInput, options: RequestOptions): Promise<string[]> {
	const candidates: string[] = [];
	const add = (url: string | undefined): void => {
		if (!url || !isSafeEndpoint(url) || candidates.includes(url)) return;
		candidates.push(url);
	};

	if (input.authorizationServer) {
		if (input.authorizationServer.includes("/.well-known/")) add(input.authorizationServer);
		else for (const url of issuerCandidates(input.authorizationServer)) add(url);
	}

	// Best effort, and never fatal: our own servers 404 this document.
	const resourceMetadata = input.challenge?.params.resource_metadata;
	if (resourceMetadata && isSafeEndpoint(resourceMetadata)) {
		const document = await fetchJsonDocument(resourceMetadata, options).catch(() => undefined);
		for (const entry of asArray(document?.authorization_servers) ?? []) {
			if (typeof entry !== "string") continue;
			for (const url of issuerCandidates(entry)) add(url);
		}
	}

	for (const url of issuerCandidates(input.serverUrl)) add(url);
	return candidates;
}

/**
 * Origin-level metadata first: it is what our fleet actually serves, and trying
 * the path-scoped location first would cost every connection an extra 404.
 */
function issuerCandidates(issuer: string): string[] {
	let parsed: URL;
	try {
		parsed = new URL(issuer);
	} catch {
		return [];
	}
	const path = parsed.pathname.replace(/\/+$/, "");
	const origin = parsed.origin;
	return [
		`${origin}/.well-known/oauth-authorization-server`,
		...(path ? [`${origin}/.well-known/oauth-authorization-server${path}`] : []),
		`${origin}/.well-known/openid-configuration`,
		...(path ? [`${origin}${path}/.well-known/openid-configuration`] : []),
	];
}

function parseMetadata(document: Record<string, unknown> | undefined): AuthorizationServerMetadata | undefined {
	const record = asRecord(document);
	const tokenEndpoint = readString(record, "token_endpoint");
	if (!tokenEndpoint || !isSafeEndpoint(tokenEndpoint)) return undefined;

	const authorizationEndpoint = readString(record, "authorization_endpoint");
	const registrationEndpoint = readString(record, "registration_endpoint");
	return {
		issuer: readString(record, "issuer"),
		authorization_endpoint:
			authorizationEndpoint && isSafeEndpoint(authorizationEndpoint) ? authorizationEndpoint : undefined,
		token_endpoint: tokenEndpoint,
		registration_endpoint:
			registrationEndpoint && isSafeEndpoint(registrationEndpoint) ? registrationEndpoint : undefined,
		scopes_supported: readStringArray(record, "scopes_supported"),
		token_endpoint_auth_methods_supported: readStringArray(record, "token_endpoint_auth_methods_supported"),
		code_challenge_methods_supported: readStringArray(record, "code_challenge_methods_supported"),
	};
}

function readStringArray(record: Record<string, unknown> | undefined, key: string): string[] | undefined {
	const values = asArray(record?.[key]);
	if (!values) return undefined;
	const strings = values.filter((entry): entry is string => typeof entry === "string");
	return strings.length > 0 ? strings : undefined;
}

/** Used by the browser flow, which cannot proceed without an authorization endpoint. */
export function requireAuthorizationEndpoint(metadata: AuthorizationServerMetadata): string {
	if (!metadata.authorization_endpoint) {
		throw new OAuthError("The authorization server published no authorization_endpoint.");
	}
	return assertSafeEndpoint(metadata.authorization_endpoint, "authorization_endpoint");
}
