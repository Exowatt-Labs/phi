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

// Each region becomes one space so neighbouring words cannot fuse into a phrase.
const QUOTED_REGIONS: readonly RegExp[] = [
	/```[\s\S]*?(?:```|$)/g, // fenced code, closed or running to the end
	/~~~[\s\S]*?(?:~~~|$)/g,
	/`[^`\n]*`/g, // inline code
	/^[ \t]*>.*$/gm, // Markdown blockquote lines
	/"[^"\n]*"/g,
	/“[^”\n]*”/g,
	/‘[^’\n]*’/g,
	// ASCII single quotes only when they open after a boundary and close before one,
	// so the apostrophe in "don't" is never mistaken for a quote.
	/(^|[\s([{:,=])'[^'\n]*'(?=$|[\s.,;:!?)\]}])/gm,
];

/** `text` with code, quoted strings and blockquotes blanked out. */
export function stripQuotedRegions(text: string): string {
	let result = text;
	for (const pattern of QUOTED_REGIONS) {
		result = result.replace(pattern, (_match: string, lead?: unknown) => `${typeof lead === "string" ? lead : ""} `);
	}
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
