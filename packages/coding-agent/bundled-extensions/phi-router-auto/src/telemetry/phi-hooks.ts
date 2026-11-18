/**
 * phir telemetry in Phi (router:v7 only): the typed text of each message (captured at `input`, before skill / template
 * expansion), the route of its v7 decision, the `/rf [good|bad] <text>` command, messages typed into a running agent
 * (steer / follow-up, which reach the model without a before_agent_start), the served model from the first provider
 * response, and the session lifecycle. The v7 turn hook calls `telemetry.prompt` with the turn's message key and the text
 * taken from here, so a prompt event joins its local decision row and carries exactly what was typed.
 *
 * `/rf` (user decision 2026-10-19; phi-config's own `/feedback` is left alone) is registered only at the start of a session
 * where telemetry is live (Phi resolves commands registered after load: feedback-command.ts, verified exo.65); a bare
 * `/rf …` is intercepted at `input` only then, for the case where another extension also registered `rf`.
 * Verified against Phi 0.83.0-exo.65 docs/extensions.md (input: "Extension commands checked first … `handled` - skip agent
 * entirely") and a real-Phi probe (2026-10-19): input sees `/skill:x …` and `/template …` as typed and `@path` as text; the
 * process's initial CLI message arrives at input with `@file` contents and piped stdin already included.
 */
import type { PhirTelemetry, ServedNote } from "./telemetry.ts";
import { actionOf, jevStatusOf, tierOf, type TelemetryRoute } from "./events.ts";

export const FEEDBACK_COMMAND = "rf";
export const FEEDBACK_TELEMETRY_USAGE = "/rf [good|bad] <text>";
/** The initial CLI message when Phi was started with `@file` arguments or piped stdin (its typed part is not observable). */
export const INITIAL_WITHHELD = "[withheld: the first message included attached files or piped input; only typed text is uploaded]";
/** A routed message whose typed text no input event showed. */
export const NOT_OBSERVED_WITHHELD = "[withheld: typed text not observed]";

/** `/rf [good|bad] <text>` arguments → rating (optional) and text. */
export function parseFeedbackArgs(args: string): { readonly rating: "good" | "bad" | null; readonly text: string } {
  const t = (typeof args === "string" ? args : "").trim();
  const m = /^(good|bad)(?:\s+([\s\S]*))?$/i.exec(t);
  return m === null ? { rating: null, text: t } : { rating: m[1]!.toLowerCase() as "good" | "bad", text: (m[2] ?? "").trim() };
}

/** `/rf` typed as text (the input path when the command name is shared); null = not the feedback command. */
export function rfFromInput(text: unknown): string | null {
  if (typeof text !== "string") return null;
  const m = /^\/rf(?:\s+([\s\S]*))?$/.exec(text.trim());
  return m === null ? null : m[1] ?? "";
}

interface DecisionLike {
  readonly kind: string;
  readonly reason: string;
  readonly from: string | null;
  readonly proposed: string | null;
  readonly default: { readonly why: string } | null;
  readonly jevCalls: readonly { readonly outcome: string }[];
}

/**
 * The route of one v7 decision as the router took it: tier of the task in force after it, proposed (the router's proposal,
 * or the action it kept), applied (Phi's read-back), served unknown at this point, the switch reason when a switch was
 * applied, Jev's status. `d` null = the turn failed before a decision (everything unknown).
 */
export function v7TelemetryRoute(x: { readonly d: DecisionLike | null; readonly applyKind: string | null; readonly applied: string | null; readonly taskTier: string | null; readonly jevOn: boolean }): TelemetryRoute {
  const d = x.d;
  return {
    tier: d === null || d.reason === "policy_error" ? "unknown" : tierOf(x.taskTier),
    proposed: d === null ? null : actionOf(d.proposed ?? d.from),
    applied: actionOf(x.applied),
    served: null,
    switch: d !== null && x.applyKind === "applied" ? d.reason : "none",
    jev: jevStatusOf(d, x.jevOn),
    decision: d?.kind ?? "error",
    reason: d?.reason ?? "turn_error",
    apply: x.applyKind ?? "unknown",
  };
}


type Ctx = unknown;
interface HookHost {
  registerCommand?: (name: string, c: { description: string; handler: (args: string, ctx: never) => Promise<void> }) => void;
  on: (event: string, h: (event: never, ctx: never) => unknown) => void;
}
export interface TelemetryHookDeps {
  readonly telemetry: PhirTelemetry;
  /** The router:v7 runtime is live (not shadow): telemetry runs only then. */
  readonly active: () => boolean;
  /** `router:<armId>`. */
  readonly arm: () => string;
  /** Phi's current exact action as `provider/model@effort` (null = unknown). */
  readonly currentAction: (ctx: Ctx) => string | null;
  /** The current turn's message key (`<session>:m<seq>`; null before the first message). */
  readonly turnKey: () => string | null;
  readonly notify: (ctx: Ctx, text: string, level: "info" | "warning") => void;
  /** Gateway observation of a provider response (served-identity.ts servedFromHeaders); null = no routing header. */
  readonly servedFrom: (event: unknown, ctx: Ctx) => ServedNote | null;
  readonly record?: (event: string, data: Record<string, unknown>) => void;
  /** Phi's argv (an `@file` argument attaches file content to the initial message). Default process.argv. */
  readonly argv?: () => readonly string[];
  /** Whether stdin is a terminal (piped stdin is prepended to the initial message). Default process.stdin.isTTY. */
  readonly stdinIsTTY?: () => boolean;
}

/** What the user typed for the message now reaching before_agent_start (taken once). */
export type TypedInput = { readonly kind: "typed"; readonly text: string } | { readonly kind: "extension" } | { readonly kind: "withheld"; readonly why: string };

export interface TelemetryHooks {
  /** The typed text of the message now reaching before_agent_start (consumed once); null = no input event seen. */
  takeTyped(): TypedInput | null;
  /** /router good|bad [note]: the same feedback event. */
  routerFeedback(ctx: Ctx, rating: "good" | "bad", note: string | null): void;
}

export function installTelemetryHooks(pi: HookHost, deps: TelemetryHookDeps): TelemetryHooks {
  const t = deps.telemetry;
  let typed: TypedInput | null = null;
  let inputs = 0;
  let steers = 0;
  let announced = false;
  let rfRegistered = false;
  const live = (): boolean => deps.active() && t.gate.active;
  const say = (ctx: Ctx, m: string, level: "info" | "warning" = "info") => { try { deps.notify(ctx, m, level); } catch { /* UI best effort */ } };
  const initialHasAttachments = (): boolean => {
    try {
      const argv = (deps.argv ?? (() => process.argv))().slice(2);
      const tty = (deps.stdinIsTTY ?? (() => process.stdin.isTTY === true))();
      return argv.some((a) => a.startsWith("@") && a.length > 1) || !tty;
    } catch { return true; }
  };

  const feedback = async (ctx: Ctx, args: string): Promise<void> => {
    if (!live()) { say(ctx, `feedback not sent: telemetry is off (${deps.active() ? t.gate.why : "telemetry runs only in phir (router:v7)"})`, "warning"); return; }
    const f = parseFeedbackArgs(args);
    if (f.text === "" && f.rating === null) { say(ctx, `usage: ${FEEDBACK_TELEMETRY_USAGE} (uploaded with your last message's routing)`); return; }
    const r = await t.feedback(f);
    say(ctx, r.sent ? `feedback queued locally${f.rating === null ? "" : ` (${f.rating})`} for your last message; upload is not yet confirmed`
      : `feedback not queued (${r.why})`, r.sent ? "info" : "warning");
  };
  /** `/rf` exists only in a live telemetry session (registered at its session start; Phi resolves late registrations). */
  const registerRf = (): void => {
    if (rfRegistered || typeof pi.registerCommand !== "function") return;
    rfRegistered = true;
    pi.registerCommand(FEEDBACK_COMMAND, {
      description: `Router feedback on your last message, uploaded with router telemetry: ${FEEDBACK_TELEMETRY_USAGE}`,
      handler: async (args: string, ctx: never) => { try { await feedback(ctx, args); } catch { /* never reaches Phi */ } },
    });
  };

  pi.on("input", ((event: { text?: unknown; source?: unknown; streamingBehavior?: unknown }, ctx: Ctx) => {
    try {
      // A bare `/rf …` reaches input only when another extension also registered `rf` (Phi then suffixes both).
      const fb = rfRegistered && live() ? rfFromInput(event?.text) : null;
      if (fb !== null) { void feedback(ctx, fb).catch(() => undefined); return { action: "handled" }; }
      const source = typeof event?.source === "string" ? event.source : null;
      const text = typeof event?.text === "string" ? event.text : "";
      const sb = event?.streamingBehavior;
      if (sb === "steer" || sb === "followUp") {
        // Typed into a running agent: delivered inside the run (no before_agent_start, no v7 decision).
        if (live() && source !== "extension") {
          steers += 1;
          t.prompt({ turnId: `${deps.turnKey() ?? "none"}:${sb === "steer" ? "steer" : "followup"}${steers}`, text,
            route: { tier: "unknown", proposed: null, applied: actionOf(deps.currentAction(ctx)), served: null, switch: "none", jev: "unknown", decision: "none", reason: "in_run_message", apply: "none", delivered: sb } });
        }
        return undefined;
      }
      inputs += 1;
      // The raw input, before skill / template expansion (Phi 0.83.0-exo.65: input sees `/skill:x …` and `/template …` as
      // typed; before_agent_start sees the expanded body). The process's initial CLI message already carries `@file`
      // contents and piped stdin here, so its typed text is not observable: withheld.
      typed = source === "extension" ? { kind: "extension" }
        : inputs === 1 && source === "interactive" && initialHasAttachments() ? { kind: "withheld", why: INITIAL_WITHHELD }
          : { kind: "typed", text };
    } catch { /* never reaches Phi */ }
    return undefined;
  }) as never);

  pi.on("session_start", ((_event: unknown, ctx: Ctx) => {
    try {
      if (!deps.active()) return;
      t.setNotifier((m, level) => say(ctx, m, level));
      t.sessionStart(deps.arm());
      steers = 0;
      typed = null;
      deps.record?.("phir_telemetry", { active: t.gate.active, why: t.gate.why });
      if (t.gate.active) registerRf();
      if (!announced && t.gate.active) {
        announced = true;
        say(ctx, `router telemetry on: what you type (redacted) and the router's picks upload to router-telemetry (internal, VPN); ${FEEDBACK_TELEMETRY_USAGE} to comment`);
      } else if (!announced && /not logged in/.test(t.gate.why)) {
        announced = true;
        say(ctx, "router telemetry: not logged in, so nothing is collected; run /auto telemetry login", "warning");
      }
    } catch { /* never reaches Phi */ }
  }) as never);

  pi.on("after_provider_response", ((event: unknown, ctx: Ctx) => {
    try {
      if (!deps.active()) return;
      const status = (event as { status?: unknown } | null)?.status;
      if (typeof status === "number" && (status < 200 || status > 299)) return; // a failed call answered nothing
      t.served(deps.servedFrom(event, ctx));
    } catch { /* never reaches Phi */ }
  }) as never);

  pi.on("agent_end", (() => { try { t.turnEnd(); } catch { /* never reaches Phi */ } }) as never);
  pi.on("session_shutdown", (async () => { try { await t.shutdown(); } catch { /* never reaches Phi */ } }) as never);

  return {
    takeTyped: () => { const x = typed; typed = null; return x; },
    routerFeedback: (_ctx, rating, note) => { try { if (live()) void t.feedback({ rating, text: note ?? "" }); } catch { /* never reaches Phi */ } },
  };
}
