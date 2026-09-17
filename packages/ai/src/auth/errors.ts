export type OAuthTokenErrorCode = "invalid_grant" | (string & {});

export interface AuthRequiredDetails {
	provider: string;
	reason: "invalid_grant";
	loginCommand: "phi";
	interactiveCommand: string;
	credentialInvalidated: boolean;
}

/** Structured OAuth token-endpoint failure; never includes token response bodies. */
export class OAuthTokenError extends Error {
	readonly oauthErrorCode: OAuthTokenErrorCode;
	readonly status: number;
	readonly endpoint?: string;

	constructor(oauthErrorCode: OAuthTokenErrorCode, status: number, endpoint?: string) {
		super(
			`OAuth token request failed. status=${status}${endpoint ? `; url=${endpoint}` : ""}; error=${oauthErrorCode}`,
		);
		this.name = "OAuthTokenError";
		this.oauthErrorCode = oauthErrorCode;
		this.status = status;
		this.endpoint = endpoint;
	}
}

/** Terminal refresh failure that requires an interactive login rather than retry. */
export function isInvalidGrantError(error: unknown): boolean {
	if (error instanceof OAuthTokenError) return error.oauthErrorCode === "invalid_grant";
	if (typeof error === "object" && error !== null && "oauthErrorCode" in error) {
		return (error as { oauthErrorCode?: unknown }).oauthErrorCode === "invalid_grant";
	}
	return error instanceof Error && /\binvalid_grant\b/iu.test(error.message);
}
