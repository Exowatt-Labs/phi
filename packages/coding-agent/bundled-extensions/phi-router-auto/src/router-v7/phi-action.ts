/** Phi's exact action in force (model + thinking level) read from a hook context; undefined when either is unknown. */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { ExactAction } from "../contracts/core.ts";

export function currentAction(ctx: ExtensionContext): ExactAction | undefined {
  if (ctx.model === undefined || ctx.thinkingLevel === undefined) return undefined;
  return { providerId: ctx.model.provider, modelId: ctx.model.id, effort: ctx.thinkingLevel };
}
