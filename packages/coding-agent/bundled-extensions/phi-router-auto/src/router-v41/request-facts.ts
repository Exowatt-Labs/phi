/**
 * Router v6 request facts from the Jev question catalogue v2 (docs/research/2026-10-09-jev-question-catalogue.md;
 * frozen questions eval/jev/new-questions/questions-nq-v2.json). Adopted questions only, each its own switch and each
 * asked in its OWN Jev request (merged batches failed the ≤ 0.05 |Δp| rule; max 0.093):
 *
 * - S1 output length (short / medium / long; 3 rotations) → output-token multiplier for the EV cost estimate.
 * - S2 explicit effort preference (quick / thorough / unstated; 3 rotations) → `thorough`: start effort +1 within the
 *   chosen tier; `quick`: log only (refine).
 * - S3 programming language (7 options; 3 rotations) → log only.
 * - S4 needs current info (noul, 2 wordings) > 0.635 → replaces the deterministic `web_current` trait (pattern P 0).
 * - S5 user accepts the previous reply (noul, 2 wordings) > 0.715 → positive outcome-proxy log at a later turn.
 *
 * Real-session egress stays locked (SPEC §5, §v6.10.7): the caller's state builder refuses and the deterministic
 * fallbacks decide — S1 unknown (no change), S2 effort regex, S3 keyword rule, S4 unknown, S5 unknown. Pure apart from
 * the injected Jev client and clock. Nothing here predicts difficulty or judges correctness (visible read-offs only).
 */
import type { JevAnswer, JevClient, JevQuestionSet } from "../layers/jev/client.ts";
import type { PublicBenchmarkState } from "../layers/jev/public-state.ts";
import { jevCallLog } from "./decision-log.ts";
import { askWithDeadline } from "./gate-jev.ts";
import { RouterV41ContractError } from "./parse.ts";
import { questionFileDigest } from "./trajectory-trigger.ts";
import type { JevCallLog } from "./types.ts";

export const REQUEST_FACTS_REVISION = "request-facts/v1" as const;
export const REQUEST_FACTS_KEYS = ["revision", "questionFile", "questionFileDigest", "currentInfoThreshold", "userAcceptsThreshold", "outputLengthMultipliers", "deadlineMs"] as const;
export const OUTPUT_LENGTHS = ["short", "medium", "long"] as const;
export type OutputLength = (typeof OUTPUT_LENGTHS)[number];
export const EFFORT_PREFS = ["quick", "thorough", "unstated"] as const;
export type EffortPref = (typeof EFFORT_PREFS)[number];
export const PROG_LANGUAGES = ["python", "javascript_typescript", "jvm_dotnet", "c_cpp_rust_go", "web_sql_shell", "other_language", "none"] as const;
export type ProgLanguage = (typeof PROG_LANGUAGES)[number];

export interface RequestFactsParams {
  readonly revision: typeof REQUEST_FACTS_REVISION;
  readonly questionFile: string;
  readonly questionFileDigest: string;
  /** S4: P(current info) strictly above → `web_current` true (fitted 0.635: fire 1.6%, P 1.00, R 0.57). */
  readonly currentInfoThreshold: number;
  /** S5: P(user accepts) strictly above → positive proxy (fitted 0.715: fire 1.9%). */
  readonly userAcceptsThreshold: number;
  /** S1 class → multiplier on the per-call realized output tokens (WildChat class medians vs unstated: 0.4 / 1.4 / 2.5). */
  readonly outputLengthMultipliers: Readonly<Record<OutputLength, number>>;
  readonly deadlineMs: number;
}

const fail = (w: string, m: string): never => { throw new RouterV41ContractError(w, m); };

export function parseRequestFactsParams(raw: unknown, where = "params.v6.requestFacts"): RequestFactsParams {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) fail(where, "must be an object");
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!(REQUEST_FACTS_KEYS as readonly string[]).includes(k)) fail(`${where}.${k}`, "unknown key");
  for (const k of REQUEST_FACTS_KEYS) if (!Object.hasOwn(o, k)) fail(`${where}.${k}`, "missing");
  if (o.revision !== REQUEST_FACTS_REVISION) fail(`${where}.revision`, `must be ${REQUEST_FACTS_REVISION}`);
  const str = (k: string): string => (typeof o[k] === "string" && o[k] !== "" ? o[k] as string : fail(`${where}.${k}`, "must be a non-empty string"));
  const prob = (k: string): number => (typeof o[k] === "number" && (o[k] as number) >= 0 && (o[k] as number) <= 1 ? o[k] as number : fail(`${where}.${k}`, "must be a number in [0, 1]"));
  const digest = str("questionFileDigest");
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) fail(`${where}.questionFileDigest`, "must be sha256:<64 hex>");
  const m = o.outputLengthMultipliers;
  if (m === null || typeof m !== "object" || Array.isArray(m)) fail(`${where}.outputLengthMultipliers`, "must be an object");
  const mm = m as Record<string, unknown>;
  for (const k of Object.keys(mm)) if (!(OUTPUT_LENGTHS as readonly string[]).includes(k)) fail(`${where}.outputLengthMultipliers.${k}`, "unknown class");
  const mult = Object.fromEntries(OUTPUT_LENGTHS.map((k) => [k, typeof mm[k] === "number" && (mm[k] as number) > 0 && (mm[k] as number) <= 20 ? mm[k] : fail(`${where}.outputLengthMultipliers.${k}`, "must be a number in (0, 20]")])) as Record<OutputLength, number>;
  const deadlineMs = typeof o.deadlineMs === "number" && Number.isInteger(o.deadlineMs) && o.deadlineMs >= 100 && o.deadlineMs <= 60_000 ? o.deadlineMs : fail(`${where}.deadlineMs`, "must be an integer in [100, 60000]");
  return Object.freeze({ revision: REQUEST_FACTS_REVISION, questionFile: str("questionFile"), questionFileDigest: digest, currentInfoThreshold: prob("currentInfoThreshold"),
    userAcceptsThreshold: prob("userAcceptsThreshold"), outputLengthMultipliers: Object.freeze(mult), deadlineMs });
}

export const requestFactsParamsJson = (p: RequestFactsParams): Record<string, unknown> => ({ ...p, outputLengthMultipliers: { ...p.outputLengthMultipliers } });

// ---------------------------------------------------------------- deterministic fallbacks (from scripts/jev-nq2-score.py)

const EFFORT_QUICK = /\b(quick(ly)?|brief(ly)?|short answer|in short|one (line|word|sentence)|tl;?dr|concise(ly)?|asap|just (the|give me the) (code|answer)|no explanation)\b/i;
const EFFORT_THOROUGH = /\b(detailed|in detail|in[- ]depth|thorough(ly)?|step[- ]by[- ]step|comprehensive(ly)?|elaborate|carefully|extensive(ly)?|be careful|take your time)\b/i;
const LANG_RULES: readonly (readonly [ProgLanguage, RegExp])[] = [
  ["python", /\b(python|pandas|numpy|django|flask|pip install|def \w+\(|import \w+|\.py\b|pytorch|tensorflow)\b/i],
  ["javascript_typescript", /\b(javascript|typescript|node(\.js)?|react|vue|angular|npm|const \w+ =|console\.log|\.tsx?\b|\.jsx?\b|jquery)\b/i],
  ["jvm_dotnet", /\b(java|kotlin|scala|c#|\.net|csharp|unity|spring boot|public static void|system\.out)\b/i],
  ["c_cpp_rust_go", /(\bc\+\+|\bcpp\b|#include|\brust\b|\bgolang\b|\bgo (code|program|language)\b|\bprintf\(|\bstd::|\bin c\b|\bc (code|program|language)\b)/i],
  ["web_sql_shell", /\b(html|css|sql|select .* from|bash|shell script|powershell|\.bat\b|mysql|postgres)\b/i],
  ["other_language", /\b(php|ruby|swift|matlab|lua|vba|dart|flutter|solidity|haskell|assembly|excel formula|latex|perl|julia|fortran|cobol|r (code|script|language))\b/i],
];
export const effortPrefRule = (t: string): EffortPref => (EFFORT_QUICK.test(t) ? "quick" : EFFORT_THOROUGH.test(t) ? "thorough" : "unstated");
export const progLanguageRule = (t: string): ProgLanguage => LANG_RULES.find(([, rx]) => rx.test(t))?.[0] ?? "none";

// ---------------------------------------------------------------- Jev asking

export interface Fact<T> {
  readonly value: T | null;
  /** jev (asked and answered) / rule (deterministic fallback) / unknown (no fallback). */
  readonly via: "jev" | "rule" | "unknown";
  readonly p: number | null;
  readonly probabilities?: Readonly<Record<string, number>>;
  readonly status: "asked" | "unavailable" | "refused" | "off";
  readonly reason: string | null;
}

export interface RequestFactsSwitches { readonly s1: boolean; readonly s2: boolean; readonly s3: boolean; readonly s4: boolean }

interface AskCtx {
  readonly params: RequestFactsParams;
  readonly questionFile: unknown;
  readonly jev: JevClient | null;
  readonly pinnedModel: string;
  readonly now: () => number;
  readonly state: () => PublicBenchmarkState;
}

type Raw = { answers: Readonly<Record<string, JevAnswer>> | null; status: "asked" | "unavailable" | "refused"; reason: string | null };

function questionsById(file: unknown, pin: string, ids: readonly string[]): JevQuestionSet {
  const d = questionFileDigest(file);
  if (d !== pin) throw new RouterV41ContractError("request-facts digest", `pin ${pin} != file ${d}`);
  const qs = ((file as { questions?: { id: string; jev: unknown }[] }).questions ?? []).filter((q) => ids.includes(q.id));
  if (qs.length !== ids.length) throw new RouterV41ContractError("request-facts", `missing questions ${ids.join(",")}`);
  return Object.freeze(Object.fromEntries(qs.map((q) => [q.id, q.jev]))) as JevQuestionSet;
}

/** One Jev request per question (choice: its rotations; noul: one wording). The state is built once per call site. */
class Asker {
  readonly calls: JevCallLog[] = [];
  private state: PublicBenchmarkState | null = null;
  private refused: string | null = null;
  private readonly c: AskCtx;
  constructor(c: AskCtx) { this.c = c; }
  async ask(ids: readonly string[]): Promise<Raw> {
    if (this.c.jev === null) return { answers: null, status: "unavailable", reason: "no Jev client" };
    let qs: JevQuestionSet;
    try { qs = questionsById(this.c.questionFile, this.c.params.questionFileDigest, ids); } catch (error) { return { answers: null, status: "unavailable", reason: `question file: ${(error as Error).message}`.slice(0, 200) }; }
    if (this.refused !== null) return { answers: null, status: "refused", reason: this.refused };
    if (this.state === null) {
      try { this.state = this.c.state(); } catch (error) {
        this.refused = `egress refused: ${(error as Error).message}`.slice(0, 200);
        this.calls.push(jevCallLog("request_facts", this.c.pinnedModel, { ok: false, failure: "egress_refused", latencyMs: 0 }));
        return { answers: null, status: "refused", reason: this.refused };
      }
    }
    const r = await askWithDeadline(this.c.jev, this.state, qs, this.c.params.deadlineMs, this.c.now);
    if (r.kind === "egress_refused") { this.calls.push(jevCallLog("request_facts", this.c.pinnedModel, { ok: false, failure: "egress_refused", latencyMs: r.latencyMs })); return { answers: null, status: "refused", reason: "egress refused" }; }
    if (r.kind === "deadline") { this.calls.push(jevCallLog("request_facts", this.c.pinnedModel, { ok: false, failure: "deadline", latencyMs: r.latencyMs })); return { answers: null, status: "unavailable", reason: "deadline" }; }
    if (r.kind === "threw") return { answers: null, status: "unavailable", reason: `client threw ${r.name}` };
    const log = jevCallLog("request_facts", this.c.pinnedModel, r.result);
    this.calls.push(log);
    if (!r.result.ok || log.outcome !== "ok") return { answers: null, status: "unavailable", reason: `jev ${log.outcome}` };
    return { answers: r.result.answers as Readonly<Record<string, JevAnswer>>, status: "asked", reason: null };
  }
  /** Choice over `options`, rotations `${prefix}r0..r2` averaged; null unless every rotation is well-formed. */
  async choice<T extends string>(prefix: string, options: readonly T[]): Promise<{ raw: Raw; value: T | null; probabilities: Record<T, number> | null }> {
    const ids = [0, 1, 2].map((k) => `${prefix}_r${k}`);
    const raw = await this.ask(ids);
    if (raw.answers === null) return { raw, value: null, probabilities: null };
    const sums = Object.fromEntries(options.map((o) => [o, 0])) as Record<T, number>;
    for (const id of ids) {
      const a = raw.answers[id];
      if (a?.type !== "choice") return { raw: { ...raw, status: "unavailable", reason: "answers unusable" }, value: null, probabilities: null };
      for (const o of options) { const p = a.probabilities[o]; if (!Number.isFinite(p)) return { raw: { ...raw, status: "unavailable", reason: "answers unusable" }, value: null, probabilities: null }; sums[o] += p! / ids.length; }
    }
    const value = [...options].sort((x, y) => sums[y] - sums[x] || x.localeCompare(y))[0]!;
    return { raw, value, probabilities: sums };
  }
  /** Noul with two wordings, each its own request, averaged (one wording answered → that one). */
  async noul(id: string): Promise<{ raw: Raw; p: number | null }> {
    const ps: number[] = [];
    let last: Raw = { answers: null, status: "unavailable", reason: "not asked" };
    for (const q of [id, `${id}_b`]) {
      last = await this.ask([q]);
      const a = last.answers?.[q];
      if (a?.type === "noul" && Number.isFinite(a.noul)) ps.push(a.noul);
      if (last.status === "refused") break;
    }
    return { raw: ps.length > 0 ? { answers: null, status: "asked", reason: null } : last, p: ps.length === 0 ? null : ps.reduce((x, y) => x + y, 0) / ps.length };
  }
}

const off = <T>(): Fact<T> => Object.freeze({ value: null, via: "unknown" as const, p: null, status: "off" as const, reason: "switch off" });

export interface RequestFacts {
  readonly revision: typeof REQUEST_FACTS_REVISION;
  readonly outputLength: Fact<OutputLength>;
  readonly effortPref: Fact<EffortPref>;
  readonly progLanguage: Fact<ProgLanguage>;
  /** S4: true / false from Jev; null (unknown) without Jev — the deterministic pattern is not used (precision 0). */
  readonly currentInfo: Fact<boolean>;
  readonly jevCalls: readonly JevCallLog[];
}

/** New-task request facts S1–S4 (each switch independent; each question its own request). */
export async function askRequestFacts(input: AskCtx & { readonly switches: RequestFactsSwitches; readonly message: string }): Promise<RequestFacts> {
  const a = new Asker(input);
  let outputLength: Fact<OutputLength> = off();
  let effortPref: Fact<EffortPref> = off();
  let progLanguage: Fact<ProgLanguage> = off();
  let currentInfo: Fact<boolean> = off();
  if (input.switches.s1) {
    const r = await a.choice("NQ2_output_length", OUTPUT_LENGTHS);
    outputLength = r.value !== null ? { value: r.value, via: "jev", p: r.probabilities![r.value], probabilities: r.probabilities!, status: "asked", reason: null }
      : { value: null, via: "unknown", p: null, status: r.raw.status === "asked" ? "unavailable" : r.raw.status, reason: r.raw.reason ?? "answers unusable" };
  }
  if (input.switches.s2) {
    const r = await a.choice("NQ2_effort_pref", EFFORT_PREFS);
    effortPref = r.value !== null ? { value: r.value, via: "jev", p: r.probabilities![r.value], probabilities: r.probabilities!, status: "asked", reason: null }
      : { value: effortPrefRule(input.message), via: "rule", p: null, status: r.raw.status === "asked" ? "unavailable" : r.raw.status, reason: r.raw.reason ?? "answers unusable" };
  }
  if (input.switches.s3) {
    const r = await a.choice("NQ2_prog_language", PROG_LANGUAGES);
    progLanguage = r.value !== null ? { value: r.value, via: "jev", p: r.probabilities![r.value], probabilities: r.probabilities!, status: "asked", reason: null }
      : { value: progLanguageRule(input.message), via: "rule", p: null, status: r.raw.status === "asked" ? "unavailable" : r.raw.status, reason: r.raw.reason ?? "answers unusable" };
  }
  if (input.switches.s4) {
    const r = await a.noul("NQ2_current_info");
    currentInfo = r.p !== null ? { value: r.p > input.params.currentInfoThreshold, via: "jev", p: r.p, status: "asked", reason: null }
      : { value: null, via: "unknown", p: null, status: r.raw.status === "asked" ? "unavailable" : r.raw.status, reason: r.raw.reason ?? "answers unusable" };
  }
  return Object.freeze({ revision: REQUEST_FACTS_REVISION, outputLength, effortPref, progLanguage, currentInfo, jevCalls: Object.freeze(a.calls) });
}

/** S5 at a later user message: P(user accepts the previous reply) > threshold → positive proxy (log only). */
export async function askUserAccepts(input: AskCtx): Promise<{ readonly fact: Fact<boolean>; readonly jevCalls: readonly JevCallLog[] }> {
  const a = new Asker(input);
  const r = await a.noul("NQ2_user_accepts");
  const fact: Fact<boolean> = r.p !== null ? { value: r.p > input.params.userAcceptsThreshold, via: "jev", p: r.p, status: "asked", reason: null }
    : { value: null, via: "unknown", p: null, status: r.raw.status === "asked" ? "unavailable" : r.raw.status, reason: r.raw.reason ?? "answers unusable" };
  return Object.freeze({ fact: Object.freeze(fact), jevCalls: Object.freeze(a.calls) });
}

/** S1 → multiplier on realized per-call output tokens (1 when unknown or off). */
export const outputLengthMultiplier = (p: RequestFactsParams, f: Fact<OutputLength> | null | undefined): number =>
  f?.value == null ? 1 : p.outputLengthMultipliers[f.value];
