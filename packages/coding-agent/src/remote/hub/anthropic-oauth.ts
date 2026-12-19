/**
 * The Anthropic subscription signed in on this machine (`/login anthropic`, auth.json `anthropic`
 * with `type: "oauth"`), for the hub's `claude.usage` and smart rename. Only that credential is
 * used: an API key, an environment key or any other provider never stands in for it.
 */

import { join } from "node:path";
import { getAgentDir } from "../../config.ts";
import { readStoredCredential } from "../../core/auth-storage.ts";
import { ModelRuntime } from "../../core/model-runtime.ts";

export type AnthropicOAuthState =
	/** No `anthropic` credential in auth.json. */
	| { status: "not_configured" }
	/** The `anthropic` credential is an API key, not a subscription. */
	| { status: "not_oauth" }
	| { status: "ok"; runtime: ModelRuntime; accessToken: string };

/** What the hub tells the app when the subscription is missing. */
export const ANTHROPIC_OAUTH_MISSING = "Anthropic OAuth subscription not signed in on this computer";

export class AnthropicOAuth {
	readonly authPath: string;
	private runtime: Promise<ModelRuntime> | undefined;

	constructor(agentDir: string = getAgentDir()) {
		this.authPath = join(agentDir, "auth.json");
	}

	/**
	 * The subscription's access token, refreshed (and written back to auth.json) when it expires
	 * within five minutes. Throws when the refresh fails.
	 */
	async resolve(): Promise<AnthropicOAuthState> {
		const stored = readStoredCredential("anthropic", this.authPath);
		if (!stored) return { status: "not_configured" };
		if (stored.type !== "oauth") return { status: "not_oauth" };
		const runtime = await this.modelRuntime();
		const auth = await runtime.getAuth("anthropic");
		const accessToken = auth?.auth.apiKey;
		// The credential changed type or was removed meanwhile.
		if (!accessToken) return { status: "not_configured" };
		return { status: "ok", runtime, accessToken };
	}

	/**
	 * Built-in providers only (`modelsPath: null`): a models.json override of `anthropic` (a gateway
	 * base URL, extra headers) must not redirect subscription calls. No catalog network refresh.
	 */
	private modelRuntime(): Promise<ModelRuntime> {
		if (!this.runtime) {
			const created = ModelRuntime.create({
				authPath: this.authPath,
				modelsPath: null,
				allowModelNetwork: false,
				refreshOnCreate: false,
			});
			created.catch(() => {
				if (this.runtime === created) this.runtime = undefined;
			});
			this.runtime = created;
		}
		return this.runtime;
	}
}
