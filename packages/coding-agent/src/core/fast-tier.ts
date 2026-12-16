/**
 * Which fast service tier a model can be served at (`/fast`, `--service-tier fast`). Kept apart from
 * agent-session.ts so light consumers (the phi remote bridge) can ask without loading the session.
 */

import { getOpenAIResponsesFastServiceTier, isBedrockOpenAIEndpoint } from "@earendil-works/pi-ai";
import type { Model } from "@earendil-works/pi-ai/compat";
import { supportsFastMode } from "@earendil-works/pi-ai/compat";

/** Which fast tier, if any, a model can be served at. */
export type FastTierKind = "anthropic" | "openai";

const OPENAI_TIERED_APIS: ReadonlySet<string> = new Set([
	"openai-completions",
	"openai-responses",
	"azure-openai-responses",
	"openai-codex-responses",
]);

/**
 * "anthropic" for Claude Opus models the Claude API serves in fast mode,
 * "openai" for OpenAI-style APIs that take `service_tier` (GitHub Copilot
 * rejects it), undefined when a fast tier would be ignored or refused. Amazon
 * Bedrock's OpenAI endpoints have no `fast` tier of their own, so only models
 * with a known fast wire tier there (GPT-6 Astra: `ultrafast`) qualify.
 */
export function getFastTierKind(model: Model<any> | undefined): FastTierKind | undefined {
	if (!model) return undefined;
	if (model.api === "anthropic-messages") return supportsFastMode(model) ? "anthropic" : undefined;
	if (isBedrockOpenAIEndpoint(model) && !getOpenAIResponsesFastServiceTier(model)) return undefined;
	if (OPENAI_TIERED_APIS.has(model.api) && model.provider !== "github-copilot") return "openai";
	return undefined;
}
