/**
 * Built-in `config-guard` extension: `nginx -t` for phi config, run automatically whenever a tool
 * touches it.
 *
 * A broken SKILL.md (bad YAML frontmatter, an over-long description) is otherwise only noticed at
 * the next phi startup, as a `[Skill conflicts]` diagnostic on every machine that loaded it. This
 * guard checks the file right after the tool call that changed it and appends the verdict to that
 * call's result, so the agent that broke it sees it in the same turn.
 *
 * - `write` / `edit`: the target path is classified with `classifyConfigPath`; phi config is
 *   checked with `checkConfigPaths`.
 * - `bash` / `powershell`: a cheap regex gate on the command text. Only when it matches, config
 *   files are fingerprinted (mtime + size) before the call and again after it; changed or new
 *   files are checked.
 *
 * The guard only ever appends one text block to the original content. It never flips `isError`
 * and never throws: a checker failure appends nothing. Nested calls (codemode scripts) fire the
 * same events and are handled the same way. `PHI_CONFIG_GUARD=0|false|off` disables it.
 */

import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { getAgentDir } from "../../config.ts";
import {
	type ConfigCheckResult,
	type ConfigFinding,
	type ConfigKind,
	checkConfigPaths,
	classifyConfigPath,
	formatConfigCheck,
} from "../../core/config-check.ts";
import type { ExtensionAPI, ToolResultEvent, ToolResultEventResult } from "../../core/extensions/types.ts";
import { resolvePath } from "../../utils/paths.ts";

export const CONFIG_GUARD_ENV = "PHI_CONFIG_GUARD";

/** `PHI_CONFIG_GUARD=0|false|off|no` turns the guard off. */
export function isConfigGuardDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env[CONFIG_GUARD_ENV]?.trim().toLowerCase();
	return value === "0" || value === "false" || value === "off" || value === "no";
}

/** Shell commands that may touch phi config. Everything else skips the fingerprint walk entirely. */
export const SHELL_CONFIG_GATE =
	/[\\/]\.pi[\\/]|SKILL\.md|[\\/]skills[\\/]|settings\.json|models\.json|mcp\.json|keybindings\.json|[\\/]hub[\\/]/;

const SHELL_TOOLS = new Set(["bash", "powershell"]);
const FILE_TOOLS = new Set(["write", "edit"]);
const TOP_LEVEL_CONFIG_FILES = ["settings.json", "models.json", "keybindings.json", "mcp.json"];
const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git"]);
/** Walk bounds: a snapshot never costs more than this, whatever is on disk. */
export const WALK_MAX_ENTRIES = 5000;
export const WALK_MAX_MS = 50;
/** Snapshots for calls whose result never arrives (blocked or aborted) are dropped beyond this. */
const MAX_PENDING_SNAPSHOTS = 64;
const MAX_LISTED_PATHS = 5;

function debug(message: string, error?: unknown): void {
	if (!process.env.PHI_DEBUG && !process.env.PI_DEBUG) return;
	const detail = error instanceof Error ? error.message : error === undefined ? "" : String(error);
	console.debug(`[config-guard] ${message}${detail ? `: ${detail}` : ""}`);
}

export function tildify(path: string): string {
	const home = homedir();
	if (path === home) return "~";
	return path.startsWith(`${home}${sep}`) ? `~${path.slice(home.length)}` : path;
}

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function shellQuote(path: string): string {
	return /^[\w@%+=:,./~-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`;
}

// ============================================================================
// Fingerprints
// ============================================================================

/** Absolute path → `mtimeMs:size`. */
export type Fingerprints = Map<string, string>;

export interface ConfigSnapshot {
	files: Fingerprints;
	/** The walk hit its entry or time cap, so a file missing from `files` may simply not have been reached. */
	truncated: boolean;
	/** Paths named literally in the command; always stat'ed, so their absence is real. */
	literal: Set<string>;
}

type TreeRole = "skills" | "prompts" | "themes" | "bundles";

/** Which files of a walked tree are config worth fingerprinting. */
function isTreeConfigFile(role: TreeRole, root: string, path: string): boolean {
	const name = basename(path);
	const ext = extname(name).toLowerCase();
	switch (role) {
		case "skills":
			// Skill directories hold SKILL.md; plain .md files directly in the root are skills too.
			return name === "SKILL.md" || (ext === ".md" && relative(root, path) === name);
		case "prompts":
			return ext === ".md";
		case "themes":
			return ext === ".json";
		case "bundles": {
			if (name === "SKILL.md") return true;
			const segments = relative(root, path).split(sep);
			if (ext === ".md" && segments.includes("prompts")) return true;
			if (ext === ".json" && segments.includes("themes")) return true;
			return ext === ".json" && name === "models.json" && segments.includes("models");
		}
	}
}

/** Absolute, `~`-prefixed, or relative SKILL.md paths that appear literally in a shell command. */
export function literalSkillPaths(command: string, cwd: string): string[] {
	const found = new Set<string>();
	for (const match of command.matchAll(/[^\s'"`;|&<>()=]*SKILL\.md(?![\w.])/g)) {
		const token = match[0].replace(/^(?:\$HOME|\$\{HOME\})(?=\/)/, "~");
		let absolute: string;
		if (token.startsWith("~/")) absolute = join(homedir(), token.slice(1));
		else if (isAbsolute(token)) absolute = token;
		else absolute = resolvePath(token, cwd);
		found.add(absolute);
	}
	return [...found];
}

interface WalkBudget {
	entries: number;
	deadline: number;
	truncated: boolean;
}

function overBudget(budget: WalkBudget): boolean {
	if (budget.entries >= WALK_MAX_ENTRIES || performance.now() > budget.deadline) budget.truncated = true;
	return budget.truncated;
}

async function fingerprintFile(path: string, into: Fingerprints): Promise<void> {
	try {
		const info = await stat(path);
		if (info.isFile()) into.set(path, `${info.mtimeMs}:${info.size}`);
	} catch {
		// Missing or unreadable: absent from the map.
	}
}

async function walkTree(role: TreeRole, root: string, into: Fingerprints, budget: WalkBudget): Promise<void> {
	const queue = [root];
	while (queue.length > 0) {
		if (overBudget(budget)) return;
		const dir = queue.shift();
		if (!dir) continue;
		let entries: Dirent[];
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		entries.sort((left, right) => left.name.localeCompare(right.name));
		const files: string[] = [];
		const links: string[] = [];
		for (const entry of entries) {
			budget.entries++;
			if (budget.entries > WALK_MAX_ENTRIES) {
				budget.truncated = true;
				break;
			}
			const absolute = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (!entry.name.startsWith(".") && !SKIPPED_DIRECTORIES.has(entry.name)) queue.push(absolute);
			} else if (entry.isFile() && isTreeConfigFile(role, root, absolute)) {
				files.push(absolute);
			} else if (entry.isSymbolicLink() && !entry.name.startsWith(".")) {
				links.push(absolute);
			}
		}
		// Symlinked skill directories are common (a skill authored in a repo, linked into the agent dir).
		// Cycles are bounded by the entry cap.
		const linkedDirs = new Set<string>();
		await Promise.all([
			...files.map((file) => fingerprintFile(file, into)),
			...links.map(async (link) => {
				try {
					const info = await stat(link);
					if (info.isDirectory()) linkedDirs.add(link);
					else if (info.isFile() && isTreeConfigFile(role, root, link)) {
						into.set(link, `${info.mtimeMs}:${info.size}`);
					}
				} catch {
					// Dangling link.
				}
			}),
		]);
		queue.push(...links.filter((link) => linkedDirs.has(link)));
	}
}

/**
 * Fingerprint the config phi loads: top-level settings/models/keybindings/mcp files, every skill,
 * prompt and theme under the agent dir and `<cwd>/.pi`, the hub bundle store, and any SKILL.md the
 * command names. Bounded to {@link WALK_MAX_ENTRIES} entries and {@link WALK_MAX_MS} ms.
 */
export async function snapshotConfig(options: {
	cwd: string;
	agentDir: string;
	command?: string;
	maxMs?: number;
}): Promise<ConfigSnapshot> {
	const files: Fingerprints = new Map();
	const budget: WalkBudget = {
		entries: 0,
		deadline: performance.now() + (options.maxMs ?? WALK_MAX_MS),
		truncated: false,
	};
	const projectDir = join(options.cwd, ".pi");
	const configRoots = options.agentDir === projectDir ? [options.agentDir] : [options.agentDir, projectDir];
	const literal = new Set(options.command ? literalSkillPaths(options.command, options.cwd) : []);

	await Promise.all([
		...configRoots.flatMap((dir) => TOP_LEVEL_CONFIG_FILES.map((name) => fingerprintFile(join(dir, name), files))),
		...[...literal].map((path) => fingerprintFile(path, files)),
	]);
	for (const dir of configRoots) {
		for (const role of ["skills", "prompts", "themes"] as const) {
			await walkTree(role, join(dir, role), files, budget);
		}
	}
	await walkTree("bundles", join(options.agentDir, "hub", "bundles"), files, budget);
	return { files, truncated: budget.truncated, literal };
}

/** Changed and new config files between two snapshots. Deleted files are ignored. */
export function changedConfigFiles(before: ConfigSnapshot, after: ConfigSnapshot): string[] {
	const changed: string[] = [];
	for (const [path, print] of after.files) {
		const previous = before.files.get(path);
		if (previous === undefined) {
			// A file the truncated "before" walk never reached is not evidence of a new file.
			if (before.truncated && !before.literal.has(path)) continue;
			changed.push(path);
		} else if (previous !== print) {
			changed.push(path);
		}
	}
	return changed.sort();
}

// ============================================================================
// Report
// ============================================================================

function describeTarget(paths: string[]): string {
	if (paths.length === 1) return tildify(paths[0]);
	const listed = paths.slice(0, MAX_LISTED_PATHS).map(tildify).join(", ");
	const more = paths.length > MAX_LISTED_PATHS ? `, +${paths.length - MAX_LISTED_PATHS} more` : "";
	return `${paths.length} changed config files (${listed}${more})`;
}

function fallbackFindings(findings: ConfigFinding[]): string {
	return findings
		.map((finding) => {
			const where = finding.line === undefined ? "" : `:${finding.line}`;
			return `${finding.severity}: ${tildify(finding.path)}${where}: ${finding.message}`;
		})
		.join("\n");
}

function formatFindings(result: ConfigCheckResult): string {
	try {
		return formatConfigCheck(result, { color: false, tildify: true, verdict: false, summary: false }).trimEnd();
	} catch (error) {
		debug("formatConfigCheck failed", error);
		return fallbackFindings(result.findings);
	}
}

/**
 * The text block appended to a tool result. Undefined when nothing was checked (the checker did not
 * consider any of `paths` to be phi config).
 */
export function buildCheckBlock(
	paths: string[],
	result: ConfigCheckResult,
	fallbackKind?: ConfigKind,
): string | undefined {
	if (paths.length === 0) return undefined;
	if (result.findings.length === 0 && result.checked.length === 0) return undefined;
	const target = describeTarget(paths);
	const errors = result.findings.filter((finding) => finding.severity === "error").length;
	const warnings = result.findings.length - errors;

	if (result.findings.length === 0) {
		if (paths.length === 1) {
			const kind = result.checked[0]?.kind ?? fallbackKind ?? "config";
			return `✓ phi config check: ${kind} ok (${target})`;
		}
		return `✓ phi config check: ${target} ok`;
	}

	const rerun = `phi config check ${paths.map((path) => shellQuote(tildify(path))).join(" ")}`;
	if (errors > 0) {
		const skillBroken = result.findings.some((finding) => finding.severity === "error" && finding.kind === "skill");
		const counts =
			warnings > 0 ? `${plural(errors, "error")}, ${plural(warnings, "warning")}` : plural(errors, "error");
		return [
			`✗ phi config check: ${counts} in ${target}`,
			formatFindings(result),
			`phi will flag this at startup${skillBroken ? " (a broken skill is skipped)" : ""}. Fix it now, then re-run: ${rerun}`,
		].join("\n");
	}
	return [
		`! phi config check: ${plural(warnings, "warning")} in ${target}`,
		formatFindings(result),
		`phi will warn about this at startup. Fix it now, then re-run: ${rerun}`,
	].join("\n");
}

function appendBlock(event: ToolResultEvent, block: string): ToolResultEventResult {
	const content: (TextContent | ImageContent)[] = [...event.content, { type: "text", text: block }];
	return event.structuredContent === undefined ? { content } : { content, structuredContent: event.structuredContent };
}

async function checkAndReport(
	event: ToolResultEvent,
	paths: string[],
	options: { cwd: string; agentDir: string },
	fallbackKind?: ConfigKind,
): Promise<ToolResultEventResult | undefined> {
	try {
		const result = await checkConfigPaths(paths, { cwd: options.cwd, agentDir: options.agentDir });
		const block = buildCheckBlock(paths, result, fallbackKind);
		return block ? appendBlock(event, block) : undefined;
	} catch (error) {
		debug(`check failed for ${paths.join(", ")}`, error);
		return undefined;
	}
}

// ============================================================================
// Extension
// ============================================================================

export default function configGuardExtension(pi: ExtensionAPI): void {
	if (isConfigGuardDisabled()) return;

	/** Pre-call snapshots of shell calls that passed the gate, keyed by toolCallId. */
	const snapshots = new Map<string, Promise<ConfigSnapshot | undefined>>();

	const forget = (toolCallId: string) => snapshots.delete(toolCallId);

	pi.on("tool_call", async (event, ctx) => {
		if (isConfigGuardDisabled() || !SHELL_TOOLS.has(event.toolName)) return undefined;
		const command = (event.input as { command?: unknown }).command;
		if (typeof command !== "string" || !SHELL_CONFIG_GATE.test(command)) return undefined;
		const pending = snapshotConfig({ cwd: ctx.cwd, agentDir: getAgentDir(), command }).catch((error) => {
			debug("snapshot failed", error);
			return undefined;
		});
		snapshots.set(event.toolCallId, pending);
		// A call blocked by a later handler or aborted before it ran never reaches tool_result.
		while (snapshots.size > MAX_PENDING_SNAPSHOTS) {
			const oldest = snapshots.keys().next().value;
			if (oldest === undefined) break;
			snapshots.delete(oldest);
		}
		// The snapshot must be complete before the command runs.
		await pending;
		return undefined;
	});

	pi.on("tool_result", async (event, ctx) => {
		try {
			if (SHELL_TOOLS.has(event.toolName)) {
				const pending = snapshots.get(event.toolCallId);
				if (!pending) return undefined;
				forget(event.toolCallId);
				if (isConfigGuardDisabled()) return undefined;
				const before = await pending;
				if (!before) return undefined;
				const command = (event.input as { command?: unknown }).command;
				const agentDir = getAgentDir();
				const after = await snapshotConfig({
					cwd: ctx.cwd,
					agentDir,
					command: typeof command === "string" ? command : undefined,
				});
				const changed = changedConfigFiles(before, after);
				if (changed.length === 0) return undefined;
				return await checkAndReport(event, changed, { cwd: ctx.cwd, agentDir });
			}

			if (!FILE_TOOLS.has(event.toolName) || event.isError || isConfigGuardDisabled()) return undefined;
			const path = event.input.path;
			if (typeof path !== "string" || path.length === 0) return undefined;
			const absolute = resolvePath(path, ctx.cwd, { normalizeUnicodeSpaces: true, stripAtPrefix: true });
			const agentDir = getAgentDir();
			const kind = classifyConfigPath(absolute, { cwd: ctx.cwd, agentDir });
			if (!kind) return undefined;
			return await checkAndReport(event, [absolute], { cwd: ctx.cwd, agentDir }, kind);
		} catch (error) {
			debug(`tool_result handler failed for ${event.toolName}`, error);
			return undefined;
		} finally {
			forget(event.toolCallId);
		}
	});

	// Belt and braces for calls whose tool_result never fired (blocked, aborted, crashed).
	pi.on("tool_execution_end", (event) => {
		forget(event.toolCallId);
	});
	pi.on("agent_end", () => {
		snapshots.clear();
	});

	/** For tests: how many snapshots are pending. */
	pendingSnapshotCount = () => snapshots.size;
}

let pendingSnapshotCount: () => number = () => 0;

export const __testing = {
	pendingSnapshotCount: () => pendingSnapshotCount(),
};
