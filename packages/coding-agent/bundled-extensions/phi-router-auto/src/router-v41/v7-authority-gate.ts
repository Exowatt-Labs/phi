/**
 * Q11 gate on sub-agent `router` authority (docs/spec/router-v7.md Q11, §v7.8.3, §v7.13 S4 / S7; user decision
 * 2026-10-12): the user-pin detector's **recall ≥ 0.95** on the labelled sample, with precision and the `pin_unknown` rate
 * reported beside it. It gates sub-agent `router` authority only (a missed pin is what overrides the user's wish); the
 * main thread does not use the detector, so main-thread applied v7 runs without it. Until a pass is recorded here (a
 * ledger line in docs/EXPERIMENTS.md), sub-agent router authority must refuse to run and briefs keep their models
 * (`respect_brief`). The S6 tool_call hook calls `subagentAuthorityGate` before routing any brief.
 *
 * Override mechanism (requested 2026-10-13, relayed as a user decision "Full control now"; detector recall 0.555): the gate
 * also passes on a recorded user override (`Q11_USER_OVERRIDE`), never on a weakened rule, and every subagent_start row
 * names its basis (`authorityBasis`). The override record is prepared below but NOT in force: activating it means setting
 * `Q11_USER_OVERRIDE = Q11_USER_OVERRIDE_2026_10_13`, a change that needs the user's own approval in their session.
 */
export const Q11_RULE = Object.freeze({ metric: "recall" as const, threshold: 0.95, scope: "sub-agent router authority" as const, decided: "user decision 2026-10-12" });

export interface Q11Pass { readonly ledgerLine: string; readonly recall: number; readonly precision: number | null; readonly pinUnknownRate: number | null; readonly labelled: number }
/** The recorded Q11 pass (null: none yet; the last scored run reported precision 0.803 and no passing recall). */
export const Q11_RECORDED_PASS: Q11Pass | null = null;

/** A recorded user override of the Q11 precondition (the user's own decision; an agent cannot record one). */
export interface Q11UserOverride { readonly decidedAt: "2026-10-13"; readonly by: "user"; readonly reason: string; readonly residualRisk: string; readonly plannedFix: string }
/** The override as relayed on 2026-10-13 (answer "Full control now"): sub-agent router authority for testers before a Q11 pass. Prepared, not in force. */
export const Q11_USER_OVERRIDE_2026_10_13: Q11UserOverride = Object.freeze({
  decidedAt: "2026-10-13", by: "user",
  reason: "ship to testers with full sub-agent authority; Jev pin detector to follow",
  residualRisk: "pin-detector recall 0.555: about 45% of explicit sub-agent model requests may be treated as hints (never moved to a costlier model; no cross-tier downgrade before V7-SUBAGENT-TIER-V1)",
  plannedFix: "a Jev pin detector replaces the lexical detector as the primary (the lexical one stays as its deterministic twin)",
});
/** The override in force (null: none; the gate then needs a recorded recall pass). */
export const Q11_USER_OVERRIDE: Q11UserOverride | null = Q11_USER_OVERRIDE_2026_10_13;

export type AuthorityBasis = "q11_pass" | "user_override_2026-10-13" | "none";
export type AuthorityGate =
  | { readonly allowed: true; readonly basis: "q11_pass"; readonly pass: Q11Pass }
  | { readonly allowed: true; readonly basis: "user_override_2026-10-13"; readonly override: Q11UserOverride }
  | { readonly allowed: false; readonly basis: "none"; readonly why: string };

const passWhy = (pass: Q11Pass | null): string | null => {
  if (pass === null) return `no recorded Q11 pass (${Q11_RULE.metric} ≥ ${Q11_RULE.threshold})`;
  if (!(pass.recall >= Q11_RULE.threshold)) return `recorded Q11 recall ${pass.recall} < ${Q11_RULE.threshold}`;
  if (pass.ledgerLine.trim() === "") return "a Q11 pass must cite its ledger line";
  return null;
};
const overrideOk = (o: Q11UserOverride | null): o is Q11UserOverride =>
  o !== null && o.decidedAt === "2026-10-13" && o.by === "user" && typeof o.reason === "string" && o.reason.trim() !== "" && typeof o.residualRisk === "string" && o.residualRisk.trim() !== "";

/**
 * Sub-agent router authority runs only with a recorded Q11 pass whose recall meets the rule, or the recorded user override
 * (a pass wins as the basis). Anything else (none, a failing recall, a malformed override) refuses: briefs keep their models.
 */
export function subagentAuthorityGate(pass: Q11Pass | null = Q11_RECORDED_PASS, override: Q11UserOverride | null = Q11_USER_OVERRIDE): AuthorityGate {
  const why = passWhy(pass);
  if (why === null) return { allowed: true, basis: "q11_pass", pass: pass! };
  if (overrideOk(override)) return { allowed: true, basis: "user_override_2026-10-13", override };
  return { allowed: false, basis: "none", why: `${why}${override === null ? "" : "; the recorded user override is malformed"}: sub-agent briefs keep their models (respect_brief)` };
}
