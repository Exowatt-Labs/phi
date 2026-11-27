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
 */

// Apostrophes: ASCII and the typographic one phones and macOS smart quotes insert.
const NO_FEADS_PATTERNS: readonly RegExp[] = [
	// Slash forms anywhere as a token: /no-feads, /feads:no-feads, /skill:no-feads.
	/(?<![\w/:-])\/(?:(?:feads|skill):)?no-feads(?![\w-])/i,
	/\bno[\s_-]*feads\b/i,
	/\b(?:don['’]?t|do\s+not|never|stop)\s+(?:use|using|touch|touching|call|calling|log|logging|post|posting|write|writing|send|sending|put|putting|track|tracking)\b[^.\n]{0,40}?\b(?:to|in|into|on|with)?\s*feads\b/i,
	/\bwithout\s+feads\b/i,
	/\bfeads[\s-]*(?:off|free|disabled)\b/i,
	/\b(?:disable|turn\s+off|switch\s+off|pause|skip|stay\s+off)\s+feads\b/i,
	/\b(?:keep|leave)\s+(?:this|it|everything|that)\s+(?:out\s+of|off)\s+feads\b/i,
];

/** The slash command at the very start of a message: always a request, whoever sent it. */
const LEADING_SLASH = /^\s*\/(?:(?:feads|skill):)?no-feads(?![\w-])/i;

/** Who wrote a user-role input: a person, or another agent relaying text through the harness. */
export type InputAuthor = "human" | "agent";

export interface MatchNoFeadsOptions {
	/** Who wrote the input. Undefined (older clients) is treated as human. */
	author?: InputAuthor;
}

// A quoted span may wrap lines but never crosses a blank line (a paragraph break), so one
// stray quote mark cannot hide the rest of the message.
const SPAN = String.raw`(?:[^\n]|\n(?![ \t]*\n))`;
// Closing marks that also serve as apostrophes (' and ’) are word-internal when a letter or
// digit follows them ("don't", "don’t"), so they do not end the quote.
const QUOTE_SPANS: readonly RegExp[] = [
	new RegExp(String.raw`"(?:(?!")${SPAN})*"`, "g"),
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
			out.push("");
			continue;
		}
		const open = FENCE_OPEN.exec(line);
		// A backtick fence's info string may not contain a backtick.
		if (open && !(open[1][0] === "`" && line.slice(open[0].length).includes("`"))) {
			fence = { char: open[1][0], length: open[1].length };
			out.push("");
			continue;
		}
		out.push(/^[ \t]*>/.test(line) ? "" : line);
	}
	return out.join("\n");
}

/** Blank inline code: a run of N backticks up to the next run of exactly N (CommonMark). */
function stripInlineCode(text: string): string {
	let result = "";
	let index = 0;
	const runs = /`+/g;
	for (let run = runs.exec(text); run; run = runs.exec(text)) {
		const closer = new RegExp(String.raw`(?<!\`)\`{${run[0].length}}(?!\`)`, "g");
		closer.lastIndex = run.index + run[0].length;
		const close = closer.exec(text);
		if (!close) continue; // an unmatched run is literal text
		result += `${text.slice(index, run.index)} `;
		index = close.index + close[0].length;
		runs.lastIndex = index;
	}
	return result + text.slice(index);
}

/** `text` with code, quoted strings and blockquotes blanked out. */
export function stripQuotedRegions(text: string): string {
	let result = stripInlineCode(stripBlocks(text));
	for (const pattern of QUOTE_SPANS) result = result.replace(pattern, " ");
	return result;
}

/** The phrase in `text` that asks for no Feads this session, or undefined. */
export function matchNoFeads(text: string, options: MatchNoFeadsOptions = {}): string | undefined {
	const leading = LEADING_SLASH.exec(text);
	if (leading) return leading[0].trim();
	if (options.author === "agent") return undefined;
	const unquoted = stripQuotedRegions(text);
	for (const pattern of NO_FEADS_PATTERNS) {
		const match = pattern.exec(unquoted);
		if (match) return match[0].replace(/\s+/g, " ").trim();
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
