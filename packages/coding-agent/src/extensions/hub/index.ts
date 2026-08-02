import { getAgentDir } from "../../config.ts";
import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { registerHubCommands } from "./commands.ts";
import { createHubEnvironment, type HubEnvironment } from "./operations.ts";
import { registerHubTools } from "./tools.ts";

/**
 * Built-in `hub` extension: the client side of the phi hub
 * (`Exowatt-Labs/phi-hub`, `docs/contract.md`).
 *
 * Bundles of agent configuration are imported into an isolated store under the
 * agent dir and linked with exactly one absolute-path entry in the global
 * `packages` array, so enable/disable/remove stay single reversible operations
 * that never touch the user's own resource directories or settings values.
 *
 * No network or filesystem work happens here at load time — every call is
 * inside a command, a tool, or a session event.
 */
export default function hubExtension(pi: ExtensionAPI): void {
	let environment: HubEnvironment | undefined;

	const getEnvironment = (cwd: string): HubEnvironment => {
		environment ??= createHubEnvironment(cwd, getAgentDir());
		return environment;
	};

	registerHubCommands(pi, getEnvironment);
	registerHubTools(pi, getEnvironment);

	pi.on("session_start", (_event, ctx) => {
		// Re-read hub state for this session rather than trusting a cache from the previous one.
		getEnvironment(ctx.cwd).instructions.invalidate();
	});

	// `instructions/*.md` from enabled bundles are appended to the system prompt
	// for this turn only. Nothing is persisted into the session, so disabling a
	// bundle removes its instructions from the very next turn with zero residue.
	pi.on("before_agent_start", async (event, ctx) => {
		const block = await getEnvironment(ctx.cwd).instructions.getBlock();
		if (!block) return;
		return { systemPrompt: `${event.systemPrompt}\n\n${block}` };
	});
}
