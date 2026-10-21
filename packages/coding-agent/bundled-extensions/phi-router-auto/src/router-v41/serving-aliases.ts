/**
 * OWNER: router-v5 `serving`. Served model name per gateway alias (`provider/model` → e.g. claude-opus-5-5) from the
 * gateway price card's `servedBy` deployments, so serving can map an action outside the ranked pool onto the pool
 * (serving.ts poolAnchorFor). Read-only; any problem → an error the caller logs (serving then behaves as without it).
 */

import { readFileSync } from "node:fs";

import { verifiedGatewayCardV2Path } from "../eval/tau2/rate-card.ts";
import type { ServedNames } from "./serving.ts";

const CARD_SCHEMA = "phi-router.gateway-price-card.v2";
/** Region and vendor prefixes of a gateway deployment id (bedrock/global.anthropic.claude-opus-5 → claude-opus-5). */
const DEPLOYMENT_PREFIX = /^(?:(?:global|us|eu|apac|jp|au)\.)?(?:(?:anthropic|openai|amazon|meta|mistral|cohere|google|deepseek|qwen|ai21)\.)?/;

/** Model name of one deployment id (`litellm_model`): the last path segment without region / vendor prefixes. */
export function servedModelName(deployment: string): string {
  return (deployment.split("/").at(-1) ?? deployment).replace(DEPLOYMENT_PREFIX, "");
}

/** Served names from a parsed gateway price card v2 (first `servedBy` deployment of each alias). */
export function servedNamesFromCard(card: unknown): ServedNames {
  const c = card as { schema?: unknown; providers?: Record<string, { models?: { id?: unknown; servedBy?: unknown }[] }> } | null;
  if (c?.schema !== CARD_SCHEMA || typeof c.providers !== "object" || c.providers === null) throw new Error(`not a ${CARD_SCHEMA} card`);
  const out: Record<string, string> = {};
  for (const [provider, p] of Object.entries(c.providers)) {
    for (const m of p.models ?? []) {
      const first = Array.isArray(m.servedBy) ? m.servedBy[0] : undefined;
      if (typeof m.id === "string" && typeof first === "string" && first !== "") out[`${provider}/${m.id}`] = servedModelName(first);
    }
  }
  return Object.freeze(out);
}

/** Served names from the pinned gateway card (bytes checked against GATEWAY_PRICE_CARD_V2_SHA256; a mismatch throws). */
export function loadServedNames(): ServedNames {
  return servedNamesFromCard(JSON.parse(readFileSync(verifiedGatewayCardV2Path(), "utf8")));
}
