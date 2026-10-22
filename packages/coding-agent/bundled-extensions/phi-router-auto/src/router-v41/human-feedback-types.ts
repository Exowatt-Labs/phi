/**
 * OWNER: human feedback (`/feedback <text>`) — leaf contract module (no imports) for the `human_feedback` decision-log
 * row, so parse.ts and types.ts (packaged with the native τ² cell) do not pull in the command or the extractor.
 * Semantics: feedback-command.ts (recording), feedback-extract.ts (deterministic interpretation, done later, offline),
 * src/eval/router-refit/human-feedback.ts (batch learning; labelSource "human", never pooled with grader labels).
 *
 * The row carries the user's free text verbatim. It is stored in the LOCAL decision log only (router v6 §v6.10.7) and is
 * never sent anywhere: no model or Jev call reads it (real-session Jev egress is locked).
 */

export const HUMAN_FEEDBACK_VERSION = "human-feedback-v1" as const;
export const HUMAN_FEEDBACK_MAX_TEXT = 4000;
export const HUMAN_FEEDBACK_KEY_SOURCES = ["router", "derived"] as const;

/** One routing move inside the target request (applied or held), as the decision log recorded it. */
export interface FeedbackSwitch {
  /** up | bounce | down | finish | serving | eligibility | user */
  readonly kind: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly applied: boolean;
  /** Reason code from the row (failure class, de-escalation reason, finish flag + held-by, serving reason …). */
  readonly reason: string;
  readonly recordId: string;
}

/** Routing context of the target request, snapshotted from the decision log and Phi's session entries at feedback time. */
export interface FeedbackContext {
  /** 1-based index of the target request among this session's `request_start` rows. */
  readonly requestIndex: number;
  readonly taskType: string | null;
  readonly domain: string | null;
  readonly startKey: string | null;
  readonly tier: string | null;
  /** new_request | follow_up | … (request_start resolution kind). */
  readonly startKind: string | null;
  readonly startAction: string | null;
  readonly finalAction: string | null;
  /** Distinct consecutive applied actions over the request's rows. */
  readonly path: readonly string[];
  readonly switches: readonly FeedbackSwitch[];
  /** Sum of Phi assistant + tool (subagent) usage cost in the request window; null when no usage was observed. */
  readonly costUsd: number | null;
  readonly costSource: string;
  /** provider/model of the assistant messages in the window (Phi's record; served identity stays as reported). */
  readonly models: readonly string[];
  /** The request's outcome_proxy label if one was already written (usually not: it settles at the next message). */
  readonly proxyLabel: string | null;
  /** "router" = keys from the router's own outcome-proxy keying; "derived" = `${sessionId}:m${requestIndex}`. */
  readonly keysSource: (typeof HUMAN_FEEDBACK_KEY_SOURCES)[number];
}

export interface HumanFeedbackBody {
  readonly kind: "human_feedback";
  readonly version: typeof HUMAN_FEEDBACK_VERSION;
  readonly targetScope: "request";
  readonly sessionId: string;
  readonly taskKey: string;
  /** Exactly the header requestKey (the request the feedback is about). */
  readonly requestKeys: readonly string[];
  /** recordIds of the routing decision rows of the target request. */
  readonly decisionIds: readonly string[];
  readonly context: FeedbackContext;
  /** The user's text verbatim (local only); null only if a future structured path records no text. */
  readonly text: string | null;
  readonly textPresent: boolean;
}
