/**
 * OWNER: outcome proxies (router v6 §v6.9). Deterministic text cues on the user's NEXT message, read as a reaction to
 * the previous assistant answer: `correction` (wrong / didn't work / redo / re-stated requirement / pasted failure),
 * `acceptance` (thanks / works), `new_task`, `follow_up`. Pure; no I/O, no model call.
 *
 * Text-derived, so §v6.9 item 4 applies: local-only, and the extension keeps it OFF until production rollout
 * (`OutcomeProxyConfig.textCues`). Validated on pinned WildChat pairs (eval/outcome-proxy/; docs/EXPERIMENTS.md).
 * A Jev answer to the `user_correction` question (screened elsewhere) plugs in via `JevUserCorrection` in
 * outcome-proxy.ts; the deterministic cue never calls Jev.
 */

export const USER_REACTION_CUE_VERSION = "user-reaction-cues-v2" as const;
export const USER_REACTION_LABELS = ["correction", "acceptance", "follow_up", "new_task"] as const;
export type UserReactionLabel = (typeof USER_REACTION_LABELS)[number];

export interface UserReactionCue {
  readonly label: UserReactionLabel;
  /** Rule ids that fired (closed set, safe to log; never the text). */
  readonly rules: readonly string[];
  /** Rule-level confidence in [0,1] (declared per rule, not calibrated until measured). */
  readonly confidence: number;
}

export interface ReactionContext {
  /** The previous assistant turn contained code / edited files (a pasted error then reads as "your answer failed"). */
  readonly prevAssistantHadCode?: boolean;
}

interface Rule {
  readonly id: string;
  readonly re: RegExp;
  readonly confidence: number;
}

// Correction: the user says the answer was wrong, failed, missed an instruction, or asks for a redo.
const CORRECTION: readonly Rule[] = [
  { id: "c.wrong", re: /\b(that'?s|this is|it'?s|is|was|are|answer is|you are|you'?re)\s+(still\s+)?(wrong|incorrect|not (right|correct|what i (asked|wanted|meant|need)))\b/i, confidence: 0.85 },
  { id: "c.not_what", re: /\bnot what i\s+(asked|wanted|meant|need(ed)?|said)\b/i, confidence: 0.85 },
  { id: "c.doesnt_work", re: /\b(does ?n[o']?t|did ?n[o']?t|is ?n[o']?t|has ?n[o']?t|have ?n[o']?t|still not|never|not)\s+(work|working|run|running|compile|compiling|fix|fixed|solve|solved|show|showing|display|displaying|print|printing|load|loading)(s|ed|ing)?\b|\bhas not (solved|fixed)\b|\b(nothing happens|no output|(returns?|predicts?|prints?|shows?|outputs?) (nothing|an empty|empty|none|null|nan|undefined))\b/i, confidence: 0.8 },
  { id: "c.still", re: /\b(still|same)\s+(error|issue|problem|bug|result|output|exception|getting|get|not|doesn'?t|isn'?t|wrong|happen|shows?|fails?|failing|broken)\b/i, confidence: 0.85 },
  { id: "c.you_missed", re: /\byou\s+(did ?n[o']?t|didnt|forgot|missed|ignored|have ?n[o']?t|never|misunderstood|keep|are not|aren'?t|'?re not|failed to|changed|removed|left out)\b/i, confidence: 0.8 },
  { id: "c.i_said", re: /\b(i (said|asked|told you|meant|wanted|specified|already)|as i said|like i said|i did ?n[o']?t ask)\b/i, confidence: 0.75 },
  { id: "c.redo", re: /\b(try again|retry|redo|re-?write it|do it again|start over|one more time|again[,.!]? (but|please|properly|correctly)|please fix|fix (it|this|that|the (error|issue|code|problem))|correct (it|this|that))\b/i, confidence: 0.75 },
  { id: "c.error_now", re: /\b(now|still|new|another|getting|get|got|gives?|giving|throws?|causing|causes|generates?)\b[^.\n]{0,40}\b(error|exception|access violation|crash(es)?|segfault)\b/i, confidence: 0.7 },
  { id: "c.sorry_but", re: /^\s*(sorry|hmm?|hm|um+|uh+)[,.!]*\s+(but|that|this|it)\b/i, confidence: 0.6 },
  { id: "c.error_report", re: /\b(i (get|got|am getting|'?m getting|see|receive[ds]?)|it (gives|gave|throws|threw|shows|returns|says)|there('?s| is) (an? )?)\s+(an? |the |this |following )?(error|exception|traceback|warning|problem|issue|bug)/i, confidence: 0.7 },
  { id: "c.leading_no", re: /^\s*(no|nope|wrong|incorrect|not quite|not really|nah)\b[\s,.!:]/i, confidence: 0.7 },
  { id: "c.complaint", re: /\b(why (did|do|are|would) you|you('?re| are) (not listening|repeating|wrong)|this is (useless|bad|terrible|nonsense)|makes no sense|that'?s not it|too (long|short|generic|vague|complicated|complex))\b/i, confidence: 0.7 },
  { id: "c.wrong_word", re: /\b(wrong|incorrect|error in your|bug in your|lied|you lie)\b/i, confidence: 0.55 },
];

/** A pasted failure (traceback / compiler error) right after an answer with code reads as "your code failed". */
const PASTED_FAILURE: Rule = {
  id: "c.pasted_failure",
  re: /(Traceback \(most recent call last\)|^\s*\w*(Error|Exception)\b[:(]|\berror (TS|CS|C)\d{3,5}\b|\bSyntaxError\b|\bTypeError\b|\bundefined reference\b|\bSegmentation fault\b|\bcannot find symbol\b|\bnot defined\b|\bnpm ERR!|\bpanicked at\b|\bexit (code|status) [1-9])/im,
  confidence: 0.65,
};

// Acceptance: explicit positive reaction.
const ACCEPTANCE: readonly Rule[] = [
  { id: "a.thanks", re: /\b(thanks?|thank you|thx|ty|cheers|much appreciated|appreciate (it|that|this))\b/i, confidence: 0.8 },
  { id: "a.works", re: /\b(it|that|this) (works|worked|is working|did it|fixed it)\b|\b(works|worked) (now|perfectly|great|fine)\b/i, confidence: 0.85 },
  { id: "a.praise", re: /^\s*(great|perfect|awesome|excellent|nice|cool|good job|well done|amazing|wonderful|brilliant|exactly|that'?s (it|great|perfect|right))\b/i, confidence: 0.75 },
  { id: "a.ok_only", re: /^\s*(ok(ay)?|got it|sounds good|understood|alright|yes|yep|good|fine)\s*[.!]*\s*$/i, confidence: 0.6 },
];

/** Follow-up anaphora: the message points back at the previous answer. */
const ANAPHORA = /\b(it|this|that|these|those|the (code|above|previous|script|function|answer|text|list|story|essay|query|result|output|program|table|example)|your (code|answer|response|solution|version|script)|above|previous|earlier|again|also|instead|now|continue|more|another|same|rewrite|shorten|expand|longer|shorter|next)\b/i;

function fired(rules: readonly Rule[], text: string): Rule[] {
  return rules.filter((r) => r.re.test(text));
}

/**
 * Classify the next user message. Precedence: correction > acceptance > new_task / follow_up.
 * `new_task` = no cue and no anaphora and a standalone request (≥ 60 chars) — weak (0.4); otherwise `follow_up` (0.4).
 */
export function classifyUserReaction(text: string, ctx: ReactionContext = {}): UserReactionCue {
  const t = text.trim();
  const head = t.slice(0, 600);
  const corr = fired(CORRECTION, head);
  if (ctx.prevAssistantHadCode === true && PASTED_FAILURE.re.test(t.slice(0, 2000))) corr.push(PASTED_FAILURE);
  const acc = fired(ACCEPTANCE, head);
  if (corr.length > 0) {
    // "thanks, it works" + a stray "wrong" word: a strong acceptance with only the weak wrong-word cue stays acceptance.
    const strongCorr = corr.filter((r) => r.id !== "c.wrong_word");
    if (strongCorr.length === 0 && acc.some((r) => r.id === "a.works" || r.id === "a.thanks")) {
      return { label: "acceptance", rules: acc.map((r) => r.id), confidence: Math.max(...acc.map((r) => r.confidence)) - 0.15 };
    }
    return { label: "correction", rules: corr.map((r) => r.id), confidence: Math.max(...corr.map((r) => r.confidence)) };
  }
  if (acc.length > 0) return { label: "acceptance", rules: acc.map((r) => r.id), confidence: Math.max(...acc.map((r) => r.confidence)) };
  if (!ANAPHORA.test(head) && t.length >= 60) return { label: "new_task", rules: ["n.standalone"], confidence: 0.4 };
  return { label: "follow_up", rules: ["f.default"], confidence: 0.4 };
}
