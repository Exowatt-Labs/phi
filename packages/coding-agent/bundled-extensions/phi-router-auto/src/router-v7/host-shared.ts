/**
 * Host pieces both router hosts share (the research gate, extensions/experimental-continuation-gate.ts, and the standalone
 * router v7 entry, extensions/router-v7.ts): flag names, the session-entry type, degraded-input effects, and read-only
 * session branch facts. Moved from the gate unchanged.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { loadProviderRefusals, type ProviderRefusals } from "../catalogue/provider-refusals.ts";
import type { LoadedContinuityGateParams } from "../continuity/gate-params.ts";
import { loadCatalogueRates, type Tau2CatalogueRateCard } from "../eval/tau2/rate-card.ts";

import type { DegradedCheck } from "../router-v41/types.ts";
import { ROUTER_COMMAND_USAGE, ROUTER_LIVEAB_USAGE } from "../router-v41/v6-shared.ts";
import { V7_ROUTER_USAGE } from "../router-v41/v7-commands.ts";

/** Session entry type of every router record (pi.appendEntry). */
export const ENTRY_TYPE = "phi-router-continuity-boundary-gate-v1";
export const GATE_FLAG = "router-continuity-boundary-gate";
export const PARAMS_FLAG = "router-continuity-params";
/** ROUTER-V41: decision-log JSONL path (required when params.routerV41 is present). */
export const ROUTER_V41_DECISIONS_FLAG = "router-v41-decisions-jsonl";

/** `/router` command description (one command; router v7 answers its own subset, router v6 the rest). */
export const ROUTER_COMMAND_DESCRIPTION = `Router v6 controls: ${ROUTER_COMMAND_USAGE} | (live A/B arms) ${ROUTER_LIVEAB_USAGE.replace(/^\/router /, "")}`;
/** `/router` reply when no router controls run in this session. */
export const ROUTER_CONTROLS_INACTIVE = "router v6 user controls are not active in this session (no params.v6 / userControls off)";
export const ROUTER_V7_COMMAND_DESCRIPTION = `Router v7 controls: ${V7_ROUTER_USAGE}`;
export const ROUTER_V7_CONTROLS_INACTIVE = "router v7 is not active in this session; check /auto status and the router configuration";

/** What each degraded input does to the router (notice / stderr / record text). */
export const DEGRADED_EFFECT: Readonly<Record<DegradedCheck, string>> = Object.freeze({
  realized_tokens_pin: "SWE realized-token table unavailable: EV token volumes fall back to the pool's or stay unknown",
  ev_calibration_pin: "EV calibration unavailable: every EV is unknown, so EV-gated switches are held",
  rate_card: "rate card unavailable: every boundary cost is unknown",
  jev_model_pin: "Jev answered from another model than its pin: those answers are dropped (deterministic fallbacks decide)",
  served_names: "pinned gateway card unavailable: models outside the router pool get no outage fallback",
  coldpoint_tables: "cold-point shadow table unavailable: the shadow logs the affected fields unknown (log only, no routing effect)",
  serving_dominance_tables: "gateway card or token-ratio table unavailable: outage fallback keeps dominated candidates (none without the card; no cross-family removal without the token ratio)",
});

export interface BranchEntryLike {
  readonly type?: string;
  readonly id?: string;
  readonly message?: { readonly role?: string; readonly content?: unknown };
}

/** The completed assistant message on the session branch that declared `toolCallId`. */
export function findIssuingAssistant(ctx: ExtensionContext, toolCallId: string): {
  readonly key: string;
  readonly message: { readonly content?: unknown };
} | undefined {
  let branch: readonly BranchEntryLike[];
  try {
    branch = (ctx.sessionManager?.getBranch?.() ?? []) as readonly BranchEntryLike[];
  } catch {
    return undefined;
  }
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    const message = entry?.message;
    if (entry?.type !== "message" || message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    const ids = (message.content as { type?: string; id?: string }[])
      .filter((block) => block?.type === "toolCall" && typeof block.id === "string").map((block) => block.id!);
    if (ids.includes(toolCallId)) return { key: entry.id ?? ids.join(","), message };
  }
  return undefined;
}

export function usageTotal(message: { readonly usage?: unknown }): number | null {
  const usage = message.usage as Record<string, unknown> | undefined;
  const total = usage?.totalTokens;
  return typeof total === "number" && Number.isFinite(total) && total >= 0 ? total : null;
}

export function branchOf(ctx: ExtensionContext): readonly unknown[] {
  try {
    return (ctx.sessionManager?.getBranch?.() ?? []) as readonly unknown[];
  } catch {
    return [];
  }
}

/** Previous user message and the assistant's text reply before `prompt` on the session branch ("" when unknown). */
export function v6PreviousExchange(ctx: ExtensionContext, prompt: string): { user: string; assistant: string } {
  let branch: readonly { type?: string; message?: { role?: string; content?: unknown } }[] = [];
  try { branch = (ctx.sessionManager?.getBranch?.() ?? []) as typeof branch; } catch { branch = []; }
  const text = (c: unknown): string => typeof c === "string" ? c
    : Array.isArray(c) ? c.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text as string).join("\n") : "";
  const msgs = branch.filter((e) => e?.type === "message" && e.message !== undefined).map((e) => e.message!);
  let end = msgs.length;
  // Phi may already have appended the current prompt to the branch.
  if (end > 0 && msgs[end - 1]!.role === "user" && text(msgs[end - 1]!.content) === prompt) end -= 1;
  let user = "";
  let assistant = "";
  for (let i = end - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.role === "assistant" && assistant === "") assistant = text(m.content);
    if (m.role === "user") { user = text(m.content); break; }
  }
  return { user, assistant: assistant.slice(-4000) };
}

export function phiSessionIdOf(ctx: ExtensionContext): string | null {
  try { const id = (ctx as { sessionManager?: { getSessionId?: () => unknown } }).sessionManager?.getSessionId?.(); return typeof id === "string" && id !== "" ? id : null; } catch { return null; }
}

export function defaultLoadRefusals(): ProviderRefusals {
  return loadProviderRefusals(fileURLToPath(new URL("../../eval/tau2/catalogue-overrides.json", import.meta.url)));
}

export function defaultReadParams(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function defaultLoadRateCard(loaded: LoadedContinuityGateParams): Tau2CatalogueRateCard {
  const cost = loaded.params.gate.cost;
  const actions = [...new Set([loaded.params.policy.frontierAction, loaded.params.policy.cheapAction]
    .map((action) => `${action.providerId}/${action.modelId}`))];
  return loadCatalogueRates(cost.modelsJsonPath ?? undefined, {
    actions,
    ...(cost.longTierMultipliers === null ? {} : { longTierMultipliers: cost.longTierMultipliers }),
  });
}

/** Untracked files on disk (git ls-files --others --exclude-standard); null when not a git checkout. */
export function untrackedFiles(root: string, git: (cwd: string, args: readonly string[]) => string | null): readonly string[] | null {
  const out = git(root, ["ls-files", "--others", "--exclude-standard"]);
  return out === null ? null : out.split("\n").filter(Boolean).sort();
}
