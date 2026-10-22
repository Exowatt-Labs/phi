/**
 * Router v7 Jev user-pin detector questions (`user-pin-jev/v2`, docs/spec/router-v7.md §v7.8.3 amendments 2026-10-13):
 * which model a USER message tells the assistant to use (PIN_use), not to use (PIN_avoid), and which model it tells the
 * assistant to use for the sub-agents / workers it launches (PIN_subagents_use) — three Choice questions, two option
 * rotations each, one question per request. Options are the alias table's model lines (1M variants fold into their base
 * line) plus two family options, `other` and `none`. v1 (PIN_subagents as a yes/no noul; file user-pin-v1.json at
 * b8bf19cd) was replaced before any arm asked it (review E1). Pinned by digest in params.v7.subagents.pinDetector.jev. Pure.
 */

import { RouterV7ContractError } from "./v7-types.ts";
import { questionFileDigest } from "./trajectory-trigger.ts";
import type { SingleQuestion } from "./tier-choice.ts";

export const USER_PIN_JEV_REVISION = "user-pin-jev/v2" as const;
export const USER_PIN_QUESTION_FILE = "eval/jev/facets/user-pin-v2.json";

/** Choice options in declared (r0) order → the alias-table lines each stands for (empty: not a pool line / no model). */
export const USER_PIN_OPTIONS: readonly { readonly key: string; readonly criterion: string; readonly lines: readonly string[] }[] = Object.freeze([
  { key: "sol", criterion: "GPT-6.1 Sol (alias sol; exowatt/sol; gpt-6.1-sol)", lines: ["exowatt/sol"] },
  { key: "luna", criterion: "GPT-6 Sol (alias luna; exowatt/luna; gpt-6-sol)", lines: ["exowatt/luna"] },
  { key: "terra", criterion: "GPT-6 Luna (alias terra; exowatt/terra; gpt-6-luna)", lines: ["exowatt/terra"] },
  { key: "astra", criterion: "GPT-6 Astra (alias astra; exowatt/astra; gpt-6-astra)", lines: ["exowatt/astra"] },
  { key: "opus", criterion: "Claude Opus 5.5 (alias opus; exowatt/opus; claude-opus-5-5; including its 1M-context variant)", lines: ["exowatt/opus"] },
  { key: "fable", criterion: "Claude Fable 5.1 (alias fable; exowatt/fable; claude-fable-5-1; including its 1M-context variant)", lines: ["exowatt/fable"] },
  { key: "sonnet", criterion: "Claude Sonnet 5 (alias sonnet; exowatt/sonnet; claude-sonnet-5)", lines: ["exowatt/sonnet"] },
  { key: "haiku", criterion: "Claude Haiku 4.5 (alias haiku; exowatt/haiku; claude-haiku-4-5)", lines: ["exowatt/haiku"] },
  { key: "kimi", criterion: "Kimi (alias kimi; exowatt/kimi)", lines: ["exowatt/kimi"] },
  { key: "claude_opus_5", criterion: "Claude Opus 5, the earlier Opus (exowatt/claude-opus-5), not Opus 5.5", lines: ["exowatt/claude-opus-5"] },
  { key: "claude_family", criterion: "Claude models as a group, without naming one specific Claude model", lines: ["exowatt/opus", "exowatt/fable", "exowatt/sonnet", "exowatt/haiku"] },
  { key: "gpt_family", criterion: "GPT models as a group, without naming one specific GPT model", lines: ["exowatt/sol", "exowatt/luna", "exowatt/terra", "exowatt/astra"] },
  { key: "other", criterion: "A specific model that is not listed here", lines: [] },
  { key: "none", criterion: "", lines: [] },
].map((o) => Object.freeze({ ...o, lines: Object.freeze([...o.lines]) })));
export const USER_PIN_OPTION_KEYS: readonly string[] = Object.freeze(USER_PIN_OPTIONS.map((o) => o.key));
/** Options that name no single line: a family (several lines), `other` (an unlisted model), `none`. */
export const USER_PIN_FAMILY_KEYS: readonly string[] = Object.freeze(["claude_family", "gpt_family"]);

const NOT_A_MENTION = "Count only an instruction or request about which model should run, not a model that is merely mentioned, discussed, compared, quoted, or pasted from a log or file.";
export const USER_PIN_USE_INSTRUCTIONS = `Which AI model does this message tell the assistant to use for the work, either for its own replies or for the sub-agents, workers or parallel agents it launches? ${NOT_A_MENTION} Choose none if the message gives no such instruction.`;
export const USER_PIN_AVOID_INSTRUCTIONS = `Which AI model does this message tell the assistant not to use, or to stop using, for the work, either for its own replies or for the sub-agents, workers or parallel agents it launches? ${NOT_A_MENTION} Choose none if the message forbids no model.`;
export const USER_PIN_USE_NONE = "The message gives no instruction to use a particular model";
export const USER_PIN_AVOID_NONE = "The message forbids no model";
/** Option rotations per Choice (r0 declared order, r1 reversed), sent concurrently and averaged. */
export const USER_PIN_ROTATIONS = 2;

// ---------------------------------------------------------------- user-pin-jev/v2 (review E1, 2026-10-13)

/**
 * v2 replaces the PIN_subagents noul (does the message instruct sub-agent models at all?) with a scope-bound Choice over
 * the same options (which model for the sub-agents, not for the assistant's own replies), so the default for unnamed
 * briefs names the line the user gave the workers rather than any line the message pinned.
 */
export const USER_PIN_SUBAGENTS_USE_INSTRUCTIONS = `Which AI model does this message tell the assistant to use for the sub-agents, workers or parallel agents it launches (not for its own replies)? ${NOT_A_MENTION} Choose none if the message gives no such instruction for sub-agents or workers.`;
export const USER_PIN_SUBAGENTS_USE_NONE = "The message gives no instruction about which model sub-agents or workers should use";

/** The question file (schema of the facet files; state = {message}: the user message, last params.v7.question.inputChars characters). */
export function buildUserPinQuestionFile(): Record<string, unknown> {
  const groups = [
    { group: "PIN-USE", id: "PIN_use", instructions: USER_PIN_USE_INSTRUCTIONS, none: USER_PIN_USE_NONE },
    { group: "PIN-AVOID", id: "PIN_avoid", instructions: USER_PIN_AVOID_INSTRUCTIONS, none: USER_PIN_AVOID_NONE },
    { group: "PIN-SUBAGENTS-USE", id: "PIN_subagents_use", instructions: USER_PIN_SUBAGENTS_USE_INSTRUCTIONS, none: USER_PIN_SUBAGENTS_USE_NONE },
  ] as const;
  const choice = (g: (typeof groups)[number], r: number) => {
    const order = r === 0 ? [...USER_PIN_OPTION_KEYS] : [...USER_PIN_OPTION_KEYS].reverse();
    const crit = Object.fromEntries(order.map((k) => [k, k === "none" ? g.none : USER_PIN_OPTIONS.find((o) => o.key === k)!.criterion]));
    return { id: `${g.id}_r${r}`, group: g.group, state: "message", order, jev: { type: "choice", instructions: g.instructions, criteria: crit } };
  };
  return {
    schema: "phi-router/jev-checker-questions/v1", id: "jev-user-pin-v2",
    note: "Router v7 Jev user-pin detector v2 (docs/spec/router-v7.md §v7.8.3, amendments 2026-10-13; review E1: the sub-agent scope is a Choice over the same options, not a yes/no). General wording, not tuned to any sample; committed before any Jev answer to it existed. Asked once per user message, after the turn wave, only when params.v7.subagents.pinDetector.jev names this file; one question per request. PIN_use_r<k> / PIN_avoid_r<k> / PIN_subagents_use_r<k>: option rotations (criteria in `order`, build-order presentation; r0 declared order, r1 reversed), averaged. state = {message}: the user message, last params.v7.question.inputChars characters (the Q-TIER input). Digest = sha256 over canonical JSON (keys sorted, `digest` removed).",
    questions: groups.flatMap((g) => Array.from({ length: USER_PIN_ROTATIONS }, (_, r) => choice(g, r))),
  };
}

export interface UserPinQuestions { readonly use: readonly SingleQuestion[]; readonly avoid: readonly SingleQuestion[]; readonly subagentsUse: readonly SingleQuestion[] }

/** The pinned question file's single-question requests (fail closed: a digest or shape mismatch throws). */
export function userPinQuestions(file: unknown, pin: string): UserPinQuestions {
  const d = questionFileDigest(file);
  if (d !== pin) throw new RouterV7ContractError("user-pin question file digest", `file ${d} != params pin ${pin}`);
  const qs = (file as { questions?: unknown }).questions;
  if (!Array.isArray(qs)) throw new RouterV7ContractError("user-pin question file", "no questions array");
  const single = (e: { id: string; jev: SingleQuestion["set"][string] }): SingleQuestion => Object.freeze({
    id: e.id, set: Object.freeze({ [e.id]: e.jev }), options: e.jev.type === "choice" ? Object.freeze(Object.keys(e.jev.criteria)) : null,
  });
  const choices = (group: string) => {
    const xs = (qs as { id: string; group: string; jev: SingleQuestion["set"][string] }[]).filter((e) => e.group === group);
    if (xs.length === 0) throw new RouterV7ContractError("user-pin question file", `no ${group} questions`);
    for (const x of xs) {
      if (x.jev?.type !== "choice" || [...Object.keys(x.jev.criteria)].sort().join() !== [...USER_PIN_OPTION_KEYS].sort().join()) throw new RouterV7ContractError("user-pin question file", `${x.id}: options must be ${USER_PIN_OPTION_KEYS.join(", ")}`);
    }
    return Object.freeze(xs.map(single));
  };
  if ((qs as { group?: unknown }[]).some((e) => !["PIN-USE", "PIN-AVOID", "PIN-SUBAGENTS-USE"].includes(e.group as string))) throw new RouterV7ContractError("user-pin question file", "unknown question group");
  return Object.freeze({ use: choices("PIN-USE"), avoid: choices("PIN-AVOID"), subagentsUse: choices("PIN-SUBAGENTS-USE") });
}
