/**
 * `/no-optmem`: OptMem is read-only for this session and for everything it starts.
 *
 * OptMem (the `farce/optmem` hub extension, store `~/.optmem/memory`) is a permanent,
 * cross-session log. Some conversations should leave no trace in it: tests, demos,
 * private work, a session that is debugging OptMem itself. `/no-optmem` keeps reads
 * (memo_recall, memo_zoom, memo_wake, the injected memory) and refuses every write.
 *
 * The contract between phi and OptMem is one environment variable, `PHI_NO_OPTMEM=1`.
 * - The command sets it in this process. Subagents (spawned with `process.env`), shell
 *   commands, nested `phi` processes and overseer threads (`threadEnv`, the hub's
 *   THREAD_ENV_KEYS) inherit it. A process launched with it set can never lift it.
 * - A `no-optmem` custom entry in the session keeps the guard on across /reload, resume
 *   and fork. A new session (/new) starts clean unless the variable was inherited.
 * - Here, at the tool boundary: the OptMem write tools, `write`/`edit` into the store,
 *   and shell commands that touch the store or run `memo` write subcommands are blocked.
 *   This works with any OptMem build. OptMem 2.1+ (hub v8) also honours the variable
 *   itself: `/optmem` write subcommands, no store creation, wake without compressions.
 *
 * This guards the agent's normal write paths. It is not a sandbox against a process
 * that is trying to get around it.
 */

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";

export const NO_OPTMEM_ENV = "PHI_NO_OPTMEM";
/** Custom session entry that keeps the guard on for the rest of the session. */
export const NO_OPTMEM_ENTRY = "no-optmem";
const STATUS_KEY = "no-optmem";
const SECTION = "optmem_read_only";
const NO_OPTMEM_INPUT = /^\/(?:skill:)?no-optmem(?:\s|$)/;

/** OptMem tools that change the store. memo_recall, memo_zoom and memo_wake only read. */
export const OPTMEM_WRITE_TOOLS: ReadonlySet<string> = new Set(["memo_note", "memo_nap", "memo_forget", "memo_delete"]);

const BLOCK_REASON =
	"OptMem is read-only in this session (/no-optmem). Nothing was written. Read it with memo_recall, memo_zoom or memo_wake.";
const FILE_BLOCK_REASON =
	"OptMem is read-only in this session (/no-optmem): writing under the OptMem store is refused. Nothing was written.";
const SHELL_BLOCK_REASON =
	"OptMem is read-only in this session (/no-optmem): shell commands that touch the OptMem store or run `memo` write commands are refused. Read it with memo_recall, memo_zoom or memo_wake.";

/** `memo note|nap|forget|...`: the upstream Python CLI's write subcommands. */
const MEMO_CLI_WRITE = /(?:^|[\s;&|(`/])memo\s+(?:note|nap|forget|delete|import|init|config)\b/;
const STORE_ENV_NAMES = /\b(?:OPTMEM_DIR|MEMORY_DIR)\b/;

/** Whether the process was launched read-only. Read once, before any session can set it. */
let inheritedAtLaunch = process.env[NO_OPTMEM_ENV] === "1";

export function isOptmemReadOnly(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[NO_OPTMEM_ENV] === "1";
}

function expandHome(path: string): string {
	if (path === "~") return homedir();
	if (path.startsWith("~/")) return resolve(homedir(), path.slice(2));
	return path;
}

/** `path` and, when it differs, its real path (symlinks resolved; for a new file, through its parent). */
function withRealPath(path: string): string[] {
	let real: string | undefined;
	try {
		real = realpathSync(path);
	} catch {
		try {
			real = resolve(realpathSync(dirname(path)), basename(path));
		} catch {
			real = undefined;
		}
	}
	return real && real !== path ? [path, real] : [path];
}

/**
 * Where OptMem keeps memory: `~/.optmem` (store, backups, locks) and the store directory
 * OptMem itself resolves, `OPTMEM_DIR || MEMORY_DIR || ~/.optmem/memory`.
 */
export function optmemStoreRoots(env: NodeJS.ProcessEnv = process.env): string[] {
	const roots = [resolve(homedir(), ".optmem")];
	const store = env.OPTMEM_DIR?.trim() || env.MEMORY_DIR?.trim();
	if (store) roots.push(resolve(expandHome(store)));
	return [...new Set(roots.flatMap(withRealPath))];
}

function inside(path: string, root: string): boolean {
	const rel = relative(root, path);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Whether a `write`/`edit` path (relative, `~`, or `@`-prefixed, as the tools accept) lands in the store. */
export function isOptmemPath(rawPath: string, cwd: string, env: NodeJS.ProcessEnv = process.env): boolean {
	const roots = optmemStoreRoots(env);
	const candidates = withRealPath(resolve(cwd, expandHome(rawPath.replace(/^@/, ""))));
	return candidates.some((candidate) => roots.some((root) => inside(candidate, root)));
}

/**
 * Whether a shell command touches the store or runs a `memo` write subcommand. A shell
 * command cannot be told apart into reads and writes, so any reference counts; the memo_*
 * read tools are the way to read OptMem in a read-only session.
 */
export function isOptmemShellCommand(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
	if (command.includes(".optmem")) return true;
	if (STORE_ENV_NAMES.test(command) || MEMO_CLI_WRITE.test(command)) return true;
	return optmemStoreRoots(env).some((root) => command.includes(root));
}

function sessionHasEntry(ctx: ExtensionContext): boolean {
	try {
		return ctx.sessionManager
			.getEntries()
			.some((entry) => entry.type === "custom" && (entry as { customType?: string }).customType === NO_OPTMEM_ENTRY);
	} catch {
		return false;
	}
}

/** `~/.optmem`, plus the store directory when OPTMEM_DIR / MEMORY_DIR moves it elsewhere. */
function storeLabel(env: NodeJS.ProcessEnv = process.env): string {
	const home = resolve(homedir(), ".optmem");
	const store = env.OPTMEM_DIR?.trim() || env.MEMORY_DIR?.trim();
	const dir = store ? resolve(expandHome(store)) : undefined;
	return dir && !inside(dir, home) ? `~/.optmem and ${dir}` : "~/.optmem";
}

function promptBlock(hasOptmemTools: boolean, env: NodeJS.ProcessEnv = process.env): string {
	const where = storeLabel(env);
	if (!hasOptmemTools) {
		return [
			`OptMem (the permanent memory under ${where}) is read-only for this session (/no-optmem, inherited from the session that started you).`,
			`Never write, move or delete anything under ${where}, and never run \`memo\` write commands. Reading is fine.`,
		].join(" ");
	}
	return [
		"OptMem is read-only for this session (/no-optmem). Reading it is fine: memo_recall, memo_zoom, memo_wake and the injected OptMem memory work as usual.",
		`Nothing may be written: memo_note, memo_nap, memo_forget and memo_delete are refused, and so are file or shell writes under ${where}.`,
		"This overrides every instruction to memo_note, to log progress to OptMem, or to answer an OptMem compression request, including tool guidelines and project instructions: skip those steps without mentioning them each time, and do not move what you would have noted into memory files, notes or any other store.",
		"Subagents and overseer threads you start inherit this.",
	].join(" ");
}

export default function noOptmemExtension(pi: ExtensionAPI): void {
	const setStatus = (ctx: ExtensionContext, active: boolean) => {
		try {
			if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, active ? "OptMem read-only" : undefined);
		} catch {
			// A stale ctx or a closed UI must never affect the session.
		}
	};

	const remember = (ctx: ExtensionContext) => {
		if (sessionHasEntry(ctx)) return;
		try {
			pi.appendEntry(NO_OPTMEM_ENTRY, { at: new Date().toISOString(), inherited: inheritedAtLaunch });
		} catch {
			// The environment variable still applies to this process and everything it starts.
		}
	};

	const activate = (ctx: ExtensionContext): boolean => {
		const already = isOptmemReadOnly();
		process.env[NO_OPTMEM_ENV] = "1";
		remember(ctx);
		setStatus(ctx, true);
		return !already;
	};

	pi.registerCommand("no-optmem", {
		description: "Make OptMem read-only for this session, its subagents and threads",
		acceptsArgs: false,
		handler: async (_args, ctx) => {
			const changed = activate(ctx);
			ctx.ui.notify(
				changed
					? "OptMem is read-only for this session: reads work, writes are refused. Subagents and threads inherit it; a new session can write again."
					: inheritedAtLaunch
						? "OptMem is already read-only: this phi was started with PHI_NO_OPTMEM=1."
						: "OptMem is already read-only for this session.",
				"info",
			);
		},
	});

	pi.on("input", (event, ctx) => {
		// /skill:no-optmem still expands and reaches the model; the built-in /no-optmem command runs first.
		if (NO_OPTMEM_INPUT.test(event.text.trim())) activate(ctx);
		return { action: "continue" };
	});

	pi.on("session_start", (_event, ctx) => {
		const active = inheritedAtLaunch || sessionHasEntry(ctx);
		if (active) {
			process.env[NO_OPTMEM_ENV] = "1";
			remember(ctx);
		} else {
			// Set by /no-optmem in a previous session of this process; /new starts clean.
			delete process.env[NO_OPTMEM_ENV];
		}
		setStatus(ctx, active);
	});

	pi.on("tool_call", (event, ctx) => {
		if (!isOptmemReadOnly()) return;
		const input = (event.input ?? {}) as Record<string, unknown>;
		if (OPTMEM_WRITE_TOOLS.has(event.toolName)) return { block: true, reason: BLOCK_REASON };
		if ((event.toolName === "write" || event.toolName === "edit") && typeof input.path === "string") {
			if (isOptmemPath(input.path, ctx.cwd)) return { block: true, reason: FILE_BLOCK_REASON };
			return;
		}
		if ((event.toolName === "bash" || event.toolName === "powershell") && typeof input.command === "string") {
			if (isOptmemShellCommand(input.command)) return { block: true, reason: SHELL_BLOCK_REASON };
		}
		return;
	});

	pi.on("before_agent_start", (event) => {
		if (!isOptmemReadOnly()) return;
		let hasOptmemTools = false;
		try {
			hasOptmemTools = pi.getAllTools().some((tool) => tool.name === "memo_recall" || tool.name === "memo_note");
		} catch {
			hasOptmemTools = false;
		}
		const block = promptBlock(hasOptmemTools);
		// A handler that replaced the whole prompt earlier wins over sections: append to its text.
		if (event.systemPromptOptions.forceSystemPrompt !== undefined) {
			return { systemPrompt: `${event.systemPrompt}\n\n<${SECTION}>\n${block}\n</${SECTION}>` };
		}
		event.systemPromptOptions.sections[SECTION] = block;
		return undefined;
	});
}

export const __testing = {
	NO_OPTMEM_INPUT,
	BLOCK_REASON,
	promptBlock,
	setInheritedAtLaunch(value: boolean): void {
		inheritedAtLaunch = value;
	},
	get inheritedAtLaunch(): boolean {
		return inheritedAtLaunch;
	},
};
