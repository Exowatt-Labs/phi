/**
 * The `/no-feads` trigger and the Feads tool/server predicates, shared by the
 * feads-agent guard and the MCP bridge. The trigger is the Feads GA contract's
 * section C matcher, the same one the Claude Code hook uses: case-insensitive,
 * applied only to text the human sent. A false positive only ever turns Feads
 * off for the session, which is the privacy-safe direction, but it is still a
 * bug: one quoted mention used to switch Feads off for the rest of a steward's
 * session. So:
 *
 * - The slash command at the start of the message always counts.
 * - Anything inside code (fenced or inline), quotes ("…", '…', “…”, ‘…’) or a
 *   Markdown blockquote is a mention, not a request, and never counts.
 * - Input another agent wrote (`author: "agent"`: a forwarded brief, a check-in,
 *   a scheduled-task prompt) only counts through the leading slash command.
 *   Stock T3 Code sends no `author`, so a message that opens with one of T3's
 *   provenance notes (`[T3 Code: the agent in T3 thread …]`, `[T3 Code: scheduled
 *   task …]`, `[T3 Code: this message came through T3 Code's tools…]`) is treated
 *   as agent-written too, and so is a delegated task's result that T3 hands back to
 *   the parent (`Delegated task node:delegated-task:… [completed]:` + the child's
 *   report, e.g. "no Feads calls were made"); the slash command may follow the note.
 * - "Don't put/post/write <a detail> in feads" keeps that detail off the board; it
 *   is not a request to turn Feads off. The verb form only counts with no object or
 *   with the whole work as its object (this, it, this work, anything, any of this).
 */

// Apostrophes: ASCII and the typographic one phones and macOS smart quotes insert.
const NO_FEADS_PATTERNS: readonly RegExp[] = [
	// Slash forms anywhere as a token: /no-feads, /feads:no-feads, /skill:no-feads.
	/(?<![\w/:-])\/(?:(?:feads|skill):)?no-feads(?![\w-])/i,
	/\bno[\s_-]*feads\b/i,
	// Whole-work object only, and within one paragraph: every separator (`_`) is whitespace
	// holding at most one line break, so ordinary wrapping counts but a blank line does not.
	new RegExp(
		String.raw`\b(?:don['’]?t|do_not|never|stop)_(?:use|using|touch|touching|call|calling|log|logging|post|posting|write|writing|send|sending|put|putting|track|tracking)_(?:(?:this(?:_work)?|it|anything(?:_(?:about|on|from)_(?:this|it)(?:_work)?)?|any_of_(?:this(?:_work)?|it))_)?(?:(?:to|in|into|on|with)_)?(?:the_feads_board|feads)\b`.replaceAll(
			"_",
			String.raw`(?:[^\S\n]+\n?|\n)[^\S\n]*`,
		),
		"i",
	),
	/\bwithout\s+feads\b/i,
	/\bfeads[\s-]*(?:off|free|disabled)\b/i,
	/\b(?:disable|turn\s+off|switch\s+off|pause|skip|stay\s+off)\s+feads\b/i,
	/\b(?:keep|leave)\s+(?:this|it|everything|that)\s+(?:out\s+of|off)\s+feads\b/i,
];

/** The slash command at the very start of a message: always a request, whoever sent it. */
const LEADING_SLASH = /^\s*\/(?:(?:feads|skill):)?no-feads(?![\w-])/i;

/**
 * The provenance note stock T3 Code puts at the start of a message an agent or a scheduled
 * task sent (it sets no RPC `author`). Only these exact openings count, so a person typing
 * "[T3 Code: …" mid-message is unaffected. The note runs to its fixed suffix ("…not the
 * user.]", "…not the user typing in this chat.]"), so a `]` inside a task or thread name
 * does not end it early.
 */
const T3_AGENT_NOTE =
	/^\s*(?:\[T3 Code: (?:the agent in T3 thread |scheduled task |this message came through T3 Code's tools)[^\n]*not (?:from )?the user(?: typing in this chat)?\.\]|Delegated task node:delegated-task:[^\n]*\[[a-z_]+\]:)/;

/** Strip a leading T3 provenance note or delegated-task result header, and say whether there was one. */
export function stripT3AgentNote(text: string): { text: string; agent: boolean } {
	const note = T3_AGENT_NOTE.exec(text);
	return note ? { text: text.slice(note[0].length), agent: true } : { text, agent: false };
}

/** Who wrote a user-role input: a person, or another agent relaying text through the harness. */
export type InputAuthor = "human" | "agent";

export interface MatchNoFeadsOptions {
	/** Who wrote the input. Undefined (older clients) is treated as human. */
	author?: InputAuthor;
	/** Where the input came from. A T3 provenance note only counts outside the interactive TUI
	 * (a person who pastes a T3 message into the terminal is still the author). */
	source?: "interactive" | "rpc" | "extension";
}

// A quoted span may wrap lines but never crosses a blank line (a paragraph break), so one
// stray quote mark cannot hide the rest of the message.
const SPAN = String.raw`(?:[^\n]|\n(?![ \t]*\n))`;
// Closing marks that also serve as apostrophes (' and ’) are word-internal when a letter or
// digit follows them ("don't", "don’t"), so they do not end the quote.
/** Removed content becomes this mark; phrases are matched only within the text between marks. */
const CUT = "\u0000";

const QUOTE_SPANS: readonly RegExp[] = [
	// Backslash escapes (`\"` in a pasted JSON string) do not close a double-quoted span.
	new RegExp(String.raw`"(?:\\[^\n]|(?!["\\])${SPAN})*"`, "g"),
	new RegExp(String.raw`“(?:(?!”)${SPAN})*”`, "g"),
	new RegExp(String.raw`‘(?:(?!’(?![\p{L}\p{N}]))${SPAN})*’(?![\p{L}\p{N}])`, "gu"),
	// An ASCII single quote opens only after a non-word character ("it's" never opens one).
	new RegExp(String.raw`(?<![\p{L}\p{N}])'(?=\S)(?:(?!'(?![\p{L}\p{N}]))${SPAN})*?'(?![\p{L}\p{N}])`, "gu"),
];

const FENCE_OPEN = /^[ \t]{0,3}(`{3,}|~{3,})/;

/** Blank fenced blocks (CommonMark: a fence opens at a line start and closes on a line of at
 * least as many of the same character; an unclosed fence runs to the end) and `>` lines. */
function stripBlocks(text: string): string {
	const out: string[] = [];
	let fence: { char: string; length: number } | undefined;
	for (const line of text.split("\n")) {
		if (fence) {
			const close = new RegExp(`^[ \\t]{0,3}[${fence.char}]{${fence.length},}[ \\t]*$`);
			if (close.test(line)) fence = undefined;
			out.push(CUT);
			continue;
		}
		const open = FENCE_OPEN.exec(line);
		// A backtick fence's info string may not contain a backtick.
		if (open && !(open[1][0] === "`" && line.slice(open[0].length).includes("`"))) {
			fence = { char: open[1][0], length: open[1].length };
			out.push(CUT);
			continue;
		}
		out.push(/^[ \t]*>/.test(line) ? CUT : line);
	}
	return out.join("\n");
}

/** Cut inline code: a run of N backticks up to the next run of exactly N in the same paragraph. */
function stripInlineCode(text: string): string {
	let result = "";
	let index = 0;
	const runs = /`+/g;
	for (let run = runs.exec(text); run; run = runs.exec(text)) {
		const closer = new RegExp(String.raw`(?<!\`)\`{${run[0].length}}(?!\`)`, "g");
		closer.lastIndex = run.index + run[0].length;
		const close = closer.exec(text);
		// An unmatched run, or one whose closer lies past a blank line, is literal text.
		if (!close || /\n[ \t]*\n/.test(text.slice(run.index, close.index))) continue;
		result += `${text.slice(index, run.index)}${CUT}`;
		index = close.index + close[0].length;
		runs.lastIndex = index;
	}
	return result + text.slice(index);
}

/**
 * The parts of `text` outside code, quoted strings and blockquotes. Matching runs on each
 * part alone, so words on either side of removed content never join into a phrase.
 */
export function unquotedSegments(text: string): string[] {
	let result = stripInlineCode(stripBlocks(text.replace(/\r\n?/g, "\n")));
	for (const pattern of QUOTE_SPANS) result = result.replace(pattern, CUT);
	return result.split(CUT);
}

/** The phrase in `text` that asks for no Feads this session, or undefined. */
export function matchNoFeads(text: string, options: MatchNoFeadsOptions = {}): string | undefined {
	const note = stripT3AgentNote(text);
	const leading = LEADING_SLASH.exec(note.text);
	if (leading) return leading[0].trim();
	if (options.author === "agent" || (note.agent && options.author === undefined && options.source !== "interactive"))
		return undefined;
	const segments = unquotedSegments(note.text);
	for (const pattern of NO_FEADS_PATTERNS) {
		for (const segment of segments) {
			const match = pattern.exec(segment);
			if (match) return match[0].replace(/\s+/g, " ").trim();
		}
	}
	return undefined;
}

/**
 * Feads tool names: `mcp__<server>__*` where the (sanitized) server name contains
 * "feads" (`mcp__feads__*`, `mcp__claude_ai_Feads__*`, `mcp__feads_prod__*`), the
 * legacy `mcp_feads_*`, and `feads_*`. A server segment never spans `__`, so a
 * tool such as `mcp__github__search_feads` on another server does not match.
 */
const FEADS_TOOL = /^(?:mcp__(?:[a-z0-9-]|_(?!_))*feads(?:[a-z0-9-]|_(?!_))*__|mcp_feads_|feads_)/i;

export function isFeadsTool(name: string): boolean {
	return FEADS_TOOL.test(name);
}

/** A Feads MCP server: its name contains "feads", or its HTTP URL host does. */
export function isFeadsServerConfig(name: string, config: { type: string; url?: string } | undefined): boolean {
	if (name.toLowerCase().includes("feads")) return true;
	if (config?.type !== "http" || typeof config.url !== "string") return false;
	try {
		return new URL(config.url).hostname.toLowerCase().includes("feads");
	} catch {
		return false;
	}
}
