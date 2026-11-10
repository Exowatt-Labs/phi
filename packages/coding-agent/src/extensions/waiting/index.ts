/**
 * Built-in `waiting` extension: the `waiting_on` tool + a live "waiting on" board above the editor.
 *
 * Agents often wait on things that are not agents: a GPU render, CI, a PR merge, a deploy, a person's Slack reply.
 * Without a signal the thread just looks dead. `waiting_on` makes the wait visible: what, since when, how long it has
 * been, an optional ETA and progress bar the agent updates whenever it learns more, and an optional heartbeat that
 * wakes the agent every N minutes to re-check (with the `check` instruction it gave) and update the board.
 *
 * State is appended to the session (`waiting-on` custom entries), so the board and heartbeats survive /reload and a
 * restart. A runaway guard pauses a wait's heartbeat after MAX_UNANSWERED_HEARTBEATS beats the agent never answered.
 */

import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { isNestedSubagent } from "../subagents/index.ts";
import { buildWaitBoard, footerText } from "./render.ts";
import {
	describeWait,
	heartbeatText,
	MAX_UNANSWERED_HEARTBEATS,
	WAITING_CHANNEL,
	WAITING_ENTRY,
	WAITING_HEARTBEAT_MESSAGE,
	type Wait,
	type WaitPatch,
	WaitStore,
	type WaitsChangedEvent,
} from "./state.ts";

const WIDGET_KEY = "waiting";
const TICK_MS = 1000;
const LINGER_MS = 8000;

let activeCount = 0;
/** Waits currently open in this process (stall-guard treats an open wait like a running background job). */
export function activeWaitCount(): number {
	return activeCount;
}

export const WAITING_ON_DESCRIPTION =
	"Show the user what you are waiting on OUTSIDE the agent world — a render, build, CI run, deploy, PR review/merge, " +
	"a person's reply, a box booting — on a live board above the editor (what, since when, elapsed, optional ETA and " +
	"progress bar), so a waiting thread never looks dead. NEVER use it for agentic work: not for subagents, not for " +
	"overseer threads, not for other phi sessions — those already have their own live board, footer and wake-ups. " +
	"action 'start' opens a wait (returns its id); 'update' changes " +
	"progress (0-100), eta ('45m', '1h30m', '14:10', '2:10 PM', ISO-8601), detail or heartbeat; 'done' closes it " +
	"(status done/failed/cancelled, optional result); 'list' shows open waits. heartbeatMinutes N wakes you every " +
	"N minutes with a reminder to re-check (using `check`, e.g. a command or where to look) and call update or done.";

const Params = Type.Object({
	action: Type.Union([Type.Literal("start"), Type.Literal("update"), Type.Literal("done"), Type.Literal("list")]),
	id: Type.Optional(Type.String({ description: "Wait id from start (or its label) for update/done" })),
	what: Type.Optional(Type.String({ description: "Short label of what you wait on, e.g. '4K renders on dodo-sim'" })),
	detail: Type.Optional(Type.String({ description: "One line of current status, e.g. 'frame 7/36'" })),
	eta: Type.Optional(Type.String({ description: "'45m', '1h30m', '14:10', '2:10 PM', ISO-8601, or 'none'" })),
	progress: Type.Optional(Type.Number({ description: "Percent complete 0-100" })),
	heartbeatMinutes: Type.Optional(Type.Number({ description: "Wake me every N minutes to re-check; 0 = off" })),
	check: Type.Optional(Type.String({ description: "How to check progress; repeated in every heartbeat" })),
	status: Type.Optional(
		Type.Union([Type.Literal("done"), Type.Literal("failed"), Type.Literal("cancelled")], {
			description: "For action done; default done",
		}),
	),
	result: Type.Optional(Type.String({ description: "For action done: the outcome in a line" })),
});

function restore(ctx: ExtensionContext): Wait[] {
	const branch = ctx.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const e = branch[i];
		if (e.type === "custom" && e.customType === WAITING_ENTRY) {
			const data = e.data as { waits?: Wait[] } | undefined;
			return Array.isArray(data?.waits) ? data.waits.filter((w) => w.status === "waiting") : [];
		}
	}
	return [];
}

export default function waitingExtension(pi: ExtensionAPI): void {
	if (isNestedSubagent()) return;

	let store = new WaitStore();
	let ctxRef: ExtensionContext | undefined;
	let ticker: ReturnType<typeof setInterval> | undefined;
	let beatTimer: ReturnType<typeof setTimeout> | undefined;
	let lingerTimer: ReturnType<typeof setTimeout> | undefined;
	let beatPending = false;

	const persist = () => pi.appendEntry(WAITING_ENTRY, { waits: store.snapshot() });
	/** Tell other extensions (phi remote) the store changed. */
	const publish = () => {
		try {
			pi.events.emit(WAITING_CHANNEL, { waits: store.snapshot() } satisfies WaitsChangedEvent);
		} catch {
			// Advisory: a listener failing never affects the wait itself.
		}
	};
	// Announce support right away (empty board), so a listener can tell "nothing open" from "no waits here".
	publish();

	const clearBoard = () => {
		ctxRef?.ui.setWidget(WIDGET_KEY, undefined);
		ctxRef?.ui.setStatus(WIDGET_KEY, undefined);
	};

	const render = () => {
		const ui = ctxRef?.ui;
		activeCount = store.active().length;
		if (!ui) return;
		const waits = store.all();
		if (!waits.length) {
			clearBoard();
			return;
		}
		const now = Date.now();
		ui.setStatus(WIDGET_KEY, footerText(waits, now));
		ui.setWidget(WIDGET_KEY, (_tui, theme) => ({
			render: (width: number) => buildWaitBoard(waits, theme, Date.now(), width),
			invalidate() {},
		}));
	};

	const stopTicker = () => {
		if (ticker) clearInterval(ticker);
		ticker = undefined;
	};

	const refresh = () => {
		activeCount = store.active().length;
		if (store.active().length) {
			if (!ticker) ticker = setInterval(render, TICK_MS);
			if (lingerTimer) clearTimeout(lingerTimer);
			lingerTimer = undefined;
		} else {
			stopTicker();
			if (store.all().length && !lingerTimer)
				lingerTimer = setTimeout(() => {
					lingerTimer = undefined;
					if (store.prune(Date.now(), 0)) publish();
					render();
				}, LINGER_MS);
		}
		render();
		schedule();
		publish();
	};

	const fire = () => {
		const now = Date.now();
		const due = store.due(now);
		if (!due.length) return;
		store.beat(due, now);
		persist();
		pi.sendMessage(
			{
				customType: WAITING_HEARTBEAT_MESSAGE,
				content: heartbeatText(due, now),
				display: true,
				details: { ids: due.map((w) => w.id), labels: due.map((w) => w.what) },
			},
			{ triggerTurn: true },
		);
		render();
		publish();
	};

	const tryBeat = () => {
		if (!store.due(Date.now()).length) return;
		if (ctxRef && !ctxRef.isIdle()) {
			beatPending = true; // delivered at agent_end so a heartbeat never interrupts a working turn
			return;
		}
		beatPending = false;
		fire();
	};

	function schedule() {
		if (beatTimer) clearTimeout(beatTimer);
		beatTimer = undefined;
		const next = store.nextBeat();
		if (next === undefined) return;
		beatTimer = setTimeout(
			() => {
				beatTimer = undefined;
				tryBeat();
				schedule();
			},
			Math.max(250, Math.min(next - Date.now(), 2 ** 31 - 1)),
		);
	}

	const teardown = () => {
		stopTicker();
		if (beatTimer) clearTimeout(beatTimer);
		if (lingerTimer) clearTimeout(lingerTimer);
		beatTimer = lingerTimer = undefined;
		clearBoard();
		activeCount = 0;
	};

	pi.on("session_start", (_event, ctx) => {
		teardown();
		ctxRef = ctx;
		store = new WaitStore(restore(ctx));
		beatPending = false;
		refresh();
	});

	pi.on("session_shutdown", () => teardown());

	pi.on("agent_end", (_event, ctx) => {
		ctxRef = ctx;
		if (beatPending) {
			beatPending = false;
			// Let the turn settle first; sendMessage with triggerTurn from an idle session starts the next one.
			setTimeout(fire, 50);
		}
	});

	pi.registerTool({
		name: "waiting_on",
		label: "Waiting on",
		description: WAITING_ON_DESCRIPTION,
		promptSnippet:
			"Show the user what you are waiting on outside agents (renders, CI, PR merge, a reply) with ETA/progress + heartbeat",
		promptGuidelines: [
			"USE waiting_on only for waits outside the agent world: a render or build or long job you launched in a shell or on a box, CI, a deploy, a PR review or merge, a person's Slack reply, a box booting. Whenever you wait on one of those, call waiting_on action 'start' right away with a short `what`, an `eta` and `progress` when you can estimate them, a `heartbeatMinutes` (typically 2-15, longer for human replies) and a `check` saying how to look (command, URL, channel). Do it on your own; the user should never have to ask whether the thread is alive.",
			"NEVER use waiting_on for agentic work — not for subagents (the subagent tool shows its own live board and delivers results), not for overseer threads (the overseer threads board shows them and [overseer] messages wake you), not for other phi sessions or agent mail. After spawning threads or background subagents, just end your turn; opening a wait for them hides the threads board behind a duplicate, less useful one.",
			"On every [waiting-heartbeat] or whenever you learn more, re-check and call waiting_on 'update' (progress, eta, detail); call 'done' (status done/failed/cancelled) the moment the thing lands or stops mattering, then continue the work it unblocked. Never leave a finished wait open.",
			"Do not burn a turn polling in a sleep loop for anything longer than a couple of minutes: open the wait with a heartbeat, then end your turn or keep doing other work — the heartbeat wakes you, and the board tells the user the thread is alive. Keep `what` short (under ~30 characters) and put live status in `detail`.",
		],
		parameters: Params,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			ctxRef = ctx as unknown as ExtensionContext;
			const now = Date.now();
			const patch: WaitPatch = {
				what: params.what,
				detail: params.detail,
				eta: params.eta,
				progress: params.progress,
				heartbeatMinutes: params.heartbeatMinutes,
				check: params.check,
			};
			const reply = (text: string, extra: Record<string, unknown> = {}) => ({
				content: [{ type: "text" as const, text }],
				details: { waits: store.snapshot(), ...extra },
			});
			if (params.action === "list") {
				const act = store.active();
				return reply(act.length ? act.map((w) => describeWait(w, now)).join("\n") : "Not waiting on anything.");
			}
			if (params.action === "start") {
				const what = params.what?.trim();
				if (!what) return reply("waiting_on start needs `what` (a short label).", { error: true });
				const { wait: w, error: err } = store.start(what, patch, now);
				persist();
				refresh();
				const beat = w.heartbeatMinutes
					? ` A heartbeat will wake you every ${w.heartbeatMinutes}m to re-check${w.check ? "" : " (no `check` given — say how in an update)"}.`
					: " No heartbeat set: update it yourself, or set heartbeatMinutes.";
				return reply(
					`Waiting on ${describeWait(w, now)}.${beat} Call waiting_on update/done with id "${w.id}".${err ? ` Note: ${err}.` : ""}`,
					{ id: w.id },
				);
			}
			const w = store.find(params.id ?? params.what);
			if (!w) {
				const act = store.active();
				return reply(
					act.length
						? `No unique wait matches ${JSON.stringify(params.id ?? params.what ?? "")}. Open waits: ${act.map((x) => `${x.id} "${x.what}"`).join(", ")}.`
						: "Not waiting on anything; use action 'start'.",
					{ error: true },
				);
			}
			if (params.action === "update") {
				if (w.status !== "waiting") return reply(`${w.id} is already ${w.status}.`, { error: true });
				const err = store.apply(w, params.id ? patch : { ...patch, what: undefined }, now);
				persist();
				refresh();
				return reply(`Updated: ${describeWait(w, now)}${err ? `\nNote: ${err}` : ""}`, { id: w.id });
			}
			// done
			if (w.status === "waiting") {
				if (params.detail !== undefined) w.detail = params.detail;
				store.finish(w, params.status ?? "done", params.result, now);
				persist();
				refresh();
			}
			return reply(`Closed: ${describeWait(w, now)}`, { id: w.id });
		},
		renderCall(args, theme) {
			const a = args as Record<string, unknown>;
			const bits: string[] = [];
			if (a.what) bits.push(`“${String(a.what)}”`);
			else if (a.id) bits.push(String(a.id));
			if (typeof a.progress === "number") bits.push(`${Math.round(a.progress)}%`);
			if (a.eta) bits.push(`ETA ${String(a.eta)}`);
			if (a.detail) bits.push(String(a.detail));
			if (a.action === "done") bits.push(String(a.status ?? "done"));
			if (typeof a.heartbeatMinutes === "number" && a.heartbeatMinutes > 0) bits.push(`♡ ${a.heartbeatMinutes}m`);
			return new Text(
				`${theme.fg("accent", "◷")} ${theme.fg("toolTitle", theme.bold("waiting_on"))} ${theme.fg("muted", String(a.action ?? ""))} ${theme.fg("dim", bits.join(" · "))}`,
				0,
				0,
			);
		},
		renderResult(result, _options, theme) {
			const t = result.content.find((c) => c.type === "text");
			const text = t && "text" in t ? String(t.text) : "";
			return new Text(theme.fg("dim", text.split("\n")[0] ?? ""), 0, 0);
		},
	});

	pi.registerMessageRenderer(WAITING_HEARTBEAT_MESSAGE, (message, _options, theme) => {
		const d = (message as { details?: { labels?: string[] } }).details;
		const labels = d?.labels?.length ? d.labels.join(", ") : "open waits";
		return new Text(theme.fg("muted", `◷ heartbeat · re-checking ${labels}`), 0, 0);
	});

	pi.registerCommand("waits", {
		description: "Show what the agent is waiting on; /waits cancel <id|all> closes waits",
		handler: async (args, ctx) => {
			ctxRef = ctx as unknown as ExtensionContext;
			const [verb, ...rest] = (args ?? "").trim().split(/\s+/).filter(Boolean);
			const now = Date.now();
			if (verb === "cancel" || verb === "clear") {
				const ref = rest.join(" ");
				const targets = !ref || ref === "all" ? store.active() : [store.find(ref)].filter((w): w is Wait => !!w);
				if (!targets.length) return ctx.ui.notify(`No open wait matches "${ref}".`, "warning");
				for (const w of targets) store.finish(w, "cancelled", "cancelled by the user", now);
				persist();
				refresh();
				return ctx.ui.notify(`Cancelled ${targets.map((w) => w.id).join(", ")}.`, "info");
			}
			const act = store.active();
			if (!act.length) return ctx.ui.notify("Not waiting on anything.", "info");
			const lines = act.map((w) => {
				const paused =
					w.unanswered >= MAX_UNANSWERED_HEARTBEATS ? " (heartbeat paused: answer it or /waits cancel)" : "";
				return `${describeWait(w, now)}${w.check ? `\n    check: ${w.check}` : ""}${paused}`;
			});
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
