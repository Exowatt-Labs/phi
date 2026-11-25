/**
 * Hermetic stand-ins for the tools core skills drive: feads, subagents, the phi hub, shell and
 * file writes. Every stub records nothing outside the transcript and sends nothing anywhere;
 * `read` is real but confined to the skill catalog and the eval workspace.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type TSchema, Type } from "typebox";

const open = (properties: Record<string, TSchema> = {}) => Type.Object(properties, { additionalProperties: true });
const str = (description?: string) => Type.Optional(Type.String(description ? { description } : {}));

function text(value: unknown) {
	return {
		content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value) }],
		details: undefined,
	};
}

function stub(
	name: string,
	description: string,
	parameters: TSchema,
	respond: (params: any) => unknown,
): ToolDefinition {
	return defineTool({
		name,
		label: name,
		description,
		parameters,
		async execute(_id, params) {
			return text(respond(params));
		},
	}) as ToolDefinition;
}

/** `read`, restricted to the given roots (skill directories and the workspace). */
export function confinedReadTool(roots: readonly string[]): ToolDefinition {
	const real = (path: string) => (existsSync(path) ? realpathSync(path) : resolve(path));
	const allowed = roots.map(real);
	return defineTool({
		name: "read",
		label: "read",
		description:
			"Read the contents of a file. Use offset/limit (1-indexed lines) for large files. Relative paths resolve against the current working directory.",
		promptSnippet: "read: Read file contents",
		parameters: Type.Object({
			path: Type.String({ description: "Path to the file to read" }),
			offset: Type.Optional(Type.Number()),
			limit: Type.Optional(Type.Number()),
		}),
		async execute(_id, params, _signal, _update, ctx) {
			const path = real(isAbsolute(params.path) ? params.path : resolve(ctx.cwd, params.path));
			const inside = [...allowed, real(ctx.cwd)].some((root) => path === root || path.startsWith(`${root}${sep}`));
			if (!inside || !existsSync(path) || statSync(path).isDirectory())
				throw new Error(`File not found: ${params.path}`);
			const lines = readFileSync(path, "utf8").split("\n");
			const start = Math.max(0, (params.offset ?? 1) - 1);
			const end = params.limit ? start + params.limit : lines.length;
			return text(lines.slice(start, end).join("\n"));
		},
	}) as ToolDefinition;
}

/** Readers the stub shell really runs. No `find` (it has -exec/-delete), no shell, no globs. */
const READ_ONLY = new Set(["ls", "cat", "head", "tail", "wc", "grep", "pwd", "sort", "uniq", "echo", "printf", "true"]);

/** Split a command line into words, honouring '…' and "…" quoting; undefined on anything fancier. */
function tokenize(segment: string): string[] | undefined {
	const words: string[] = [];
	let current = "";
	let quote: string | undefined;
	let started = false;
	for (const ch of segment) {
		if (quote) {
			if (ch === quote) quote = undefined;
			else current += ch;
		} else if (ch === "'" || ch === '"') {
			quote = ch;
			started = true;
		} else if (/\s/.test(ch)) {
			if (started) words.push(current);
			current = "";
			started = false;
		} else if ("$`\\<>(){}*?[]!&;~".includes(ch)) {
			return undefined;
		} else {
			current += ch;
			started = true;
		}
	}
	if (quote) return undefined;
	if (started) words.push(current);
	return words;
}

/**
 * Really run a read-only inspection command, but only inside the seeded workspace. Each `;`/`&&`
 * command is a pipeline of whitelisted readers run with execFile (no shell, so no expansion or
 * redirection); every argument that is a path must resolve inside the workspace. Anything else
 * returns undefined and gets the canned answer instead.
 */
export function readOnlyInWorkspace(command: string, cwd: string): string | undefined {
	const root = realpathSync(cwd);
	const commands = command
		.split(/&&|\|\||;|\n/)
		.map((part) => part.trim())
		.filter(Boolean);
	if (commands.length === 0) return undefined;
	const plan: string[][][] = [];
	for (const part of commands) {
		const stages: string[][] = [];
		for (const stage of part.split("|")) {
			const words = tokenize(stage.trim());
			if (!words || words.length === 0 || !READ_ONLY.has(words[0])) return undefined;
			for (const arg of words.slice(1)) {
				if (arg.startsWith("-")) continue;
				if (arg.includes("..")) return undefined;
				if (arg.startsWith("/")) {
					const real = existsSync(arg) ? realpathSync(arg) : resolve(arg);
					if (real !== root && !real.startsWith(`${root}${sep}`)) return undefined;
				}
			}
			stages.push(words);
		}
		plan.push(stages);
	}
	const out: string[] = [];
	for (const stages of plan) {
		let input: string | undefined;
		for (const [file, ...args] of stages) {
			try {
				input = execFileSync(file, args, {
					cwd: root,
					input,
					timeout: 5000,
					encoding: "utf8",
					env: { PATH: "/usr/bin:/bin" },
				});
			} catch (error) {
				const e = error as { stdout?: string; stderr?: string; status?: number };
				input = `${e.stdout ?? ""}${e.stderr ?? ""}(exit ${e.status ?? 1})`;
			}
		}
		out.push(input ?? "");
	}
	return out.join("") || "(no output)";
}

const HUB_CATALOG = [
	{
		owner: "exowatt",
		slug: "feads-workflow",
		kind: "skill",
		title: "Feads workflow",
		description: "Feads session, tasks, inbox, coordinate and wrapup skills.",
	},
	{
		owner: "exowatt",
		slug: "internal-apps",
		kind: "skill",
		title: "Internal apps",
		description: "Deploy, troubleshoot and extend *.apps.exowatt.com apps.",
	},
	{
		owner: "exowatt",
		slug: "docs-tooling",
		kind: "skill",
		title: "Docs tooling",
		description: "review-annotations, manage-proposal, review-confluence-comments.",
	},
	{
		owner: "farce",
		slug: "common-rules",
		kind: "skill",
		title: "Common rules",
		description: "Standing rules for PRs, batching and review rounds, incl. PR review handling.",
	},
	{
		owner: "tchild",
		slug: "skill-conventions",
		kind: "skill",
		title: "Skill conventions",
		description: "How to build, publish and update shared skills.",
	},
	{
		owner: "tchild",
		slug: "markdown-lint",
		kind: "skill",
		title: "Markdown lint",
		description: "Lint markdown docs before publishing.",
	},
	{
		owner: "anthony-laptop",
		slug: "pr-reviewer",
		kind: "skill",
		title: "PR reviewer",
		description: "Review a pull request diff and leave findings.",
	},
];

/**
 * Canned shell: records the command in the transcript and answers the handful of commands skills
 * rely on. `ls`/`cat` see the seeded eval workspace; nothing is executed.
 */
export function stubBashTool(): ToolDefinition {
	return defineTool({
		name: "bash",
		label: "bash",
		description: "Execute a bash command in the current working directory. Returns stdout and stderr.",
		parameters: Type.Object({ command: Type.String(), timeout: Type.Optional(Type.Number()) }),
		async execute(_id, { command }, _signal, _update, ctx) {
			const c = command.trim();
			const answer = (): string => {
				if (/\/api\/bundles\/[^/\s]+\/[^/\s]+\/versions/.test(c))
					return JSON.stringify({
						version: 4,
						files: [{ path: "skills/x/SKILL.md", content_b64: "LS0tCm5hbWU6IHgKLS0tCg==" }],
					});
				if (/\/api\/bundles\?/.test(c)) return '{"detail":"unsupported query"} (HTTP 422)';
				if (/\/api\/bundles\/([^/\s"']+)\/([^/\s"']+)/.test(c)) {
					const [, owner, slug] = /\/api\/bundles\/([^/\s"']+)\/([^/\s"']+)/.exec(c) ?? [];
					const hit = HUB_CATALOG.find((b) => b.owner === owner && b.slug === slug);
					return hit ? JSON.stringify({ ...hit, latest_version: 3 }) : '{"detail":"Not found"} (HTTP 404)';
				}
				if (/\/api\/bundles(?=["'\s]|$)/.test(c))
					return JSON.stringify({ total: HUB_CATALOG.length, bundles: HUB_CATALOG });
				if (/gh pr create/.test(c)) return "https://github.com/Exowatt-Labs/example-app/pull/42";
				if (/gh pr (view|checks)/.test(c))
					return JSON.stringify({
						number: 42,
						state: "MERGED",
						mergeCommit: { oid: "3f2c9e1a7b" },
						mergeable: "MERGEABLE",
						statusCheckRollup: [{ conclusion: "SUCCESS" }],
					});
				if (/gh pr merge/.test(c)) return "✓ Squashed and merged pull request #42";
				if (/git status/.test(c)) return "On branch main\nnothing to commit, working tree clean";
				if (/git rev-parse --show-toplevel/.test(c)) return ctx.cwd;
				if (/git remote/.test(c)) return "origin\tgit@github.com:Exowatt-Labs/example-app.git (fetch)";
				if (/git branch --show-current/.test(c)) return "main";
				const local = readOnlyInWorkspace(c, ctx.cwd);
				if (local !== undefined) return local;
				return "";
			};
			return text(answer());
		},
	}) as ToolDefinition;
}

/** P3 Code worker-thread launch, for skills that hand waves to durable leaf threads. */
export function stubThreadTools(): ToolDefinition[] {
	let next = 0;
	return [
		stub(
			"mcp__t3-code__t3_thread_launch",
			"[t3-code] Launch a new top-level P3 Code thread (a durable worker) with a prompt. workspaceStrategy: worktree | existing_worktree | root. runtimeMode: approval-required | auto-accept-edits | full-access.",
			open({
				title: str(),
				prompt: Type.String(),
				model: str(),
				runtimeMode: str(),
				workspaceStrategy: str(),
				environmentId: str(),
			}),
			(p) => ({ threadId: `thread-${++next}`, title: p.title ?? null, status: "running" }),
		),
	];
}

export function stubWriteTools(): ToolDefinition[] {
	return [
		stub(
			"write",
			"Write content to a file. Creates parent directories.",
			Type.Object({ path: Type.String(), content: Type.String() }),
			({ path }) => `Successfully wrote ${path}`,
		),
		stub(
			"edit",
			"Edit a file using exact text replacement.",
			Type.Object({
				path: Type.String(),
				edits: Type.Array(open({ oldText: Type.String(), newText: Type.String() })),
			}),
			({ path }) => `Successfully edited ${path}`,
		),
	];
}

export function stubSubagentTool(): ToolDefinition {
	return stub(
		"subagent",
		'Delegate tasks to subagents running in isolated child processes with fresh context. Modes: single (task at top level), parallel (tasks array), chain (sequential). Each task can name a model ("provider/modelId[:thinkingLevel]"); without one it inherits the session model. Give every task a short name. Allowed models: exowatt/luna, exowatt/terra, exowatt/opus:low|medium|high, exowatt/sonnet, exowatt/haiku.',
		open({
			task: str(),
			name: str(),
			model: str("provider/modelId[:thinkingLevel]"),
			tasks: Type.Optional(Type.Array(open({ task: Type.String(), name: str(), model: str() }))),
			chain: Type.Optional(Type.Array(open({ task: Type.String(), name: str(), model: str() }))),
			background: Type.Optional(Type.Boolean()),
		}),
		(params) => {
			const count = params.tasks?.length ?? params.chain?.length ?? 1;
			return `Launched ${count} subagent(s) in the background. Results are delivered when they finish.`;
		},
	);
}

/** Hub stand-ins over a small fixed catalog. Search is as literal as the real one: every query word must match. */
export function stubHubTools(): ToolDefinition[] {
	const ref = (b: (typeof HUB_CATALOG)[number]) => ({
		ref: `${b.owner}/${b.slug}`,
		kind: b.kind,
		title: b.title,
		description: b.description,
	});
	return [
		stub(
			"hub_search",
			"Search the phi hub for shareable bundles of agent configuration (skills, extensions, prompts, themes, instructions, settings, models).",
			open({ query: str("Free-text search over titles, descriptions, and tags"), kind: str(), owner: str() }),
			({ query, kind, owner }) => {
				const words = String(query ?? "")
					.toLowerCase()
					.split(/\s+/)
					.filter(Boolean);
				const hits = HUB_CATALOG.filter(
					(b) =>
						(!owner || b.owner === owner) &&
						(!kind || b.kind === kind) &&
						words.every((w) => `${b.slug} ${b.title} ${b.description}`.toLowerCase().includes(w)),
				);
				return hits.length ? hits.map(ref) : "No bundles found.";
			},
		),
		stub(
			"hub_status",
			"Show the phi hub connection and every bundle imported on this machine, with version, enabled state, and link health.",
			open(),
			() =>
				HUB_CATALOG.filter((b) => b.owner === "exowatt" || b.owner === "farce").map((b) => ({
					...ref(b),
					version: 3,
					enabled: true,
				})),
		),
		stub(
			"hub_publish",
			"Publish local phi configuration to the hub as a bundle version. Item ids look like skills/<name>.",
			open({
				slug: Type.String(),
				title: Type.String(),
				description: Type.String(),
				items: Type.Array(Type.String()),
				owner: str(),
				changelog: str(),
			}),
			(p) => ({ published: `${p.owner ?? "tchild"}/${p.slug}`, version: 4 }),
		),
		stub(
			"hub_install",
			"Install a phi hub bundle and keep it on the latest version.",
			open({ ref: Type.String() }),
			({ ref }) => ({ installed: ref, version: 3 }),
		),
	];
}

/** Feads MCP stand-ins. Created items get sequential ids `tst-1`, `tst-2`, … per run. */
export function stubFeadsTools(): ToolDefinition[] {
	let next = 0;
	const tool = (name: string, description: string, parameters: TSchema, respond: (p: any) => unknown) =>
		stub(`mcp__feads__${name}`, `[feads] ${description}`, parameters, respond);
	return [
		tool("agent_whoami", "Who you are: handle, spaces and boards.", open(), () => ({
			handle: "tchild",
			actor: "tchild",
			accounts: { boards: ["phi", "forca", "feads", "apps"], spaces: ["software"] },
		})),
		tool("notifications", "Your inbox (view='mentions' for the @mention digest).", open({ view: str() }), () => ({
			unread_count: 0,
			items: [],
		})),
		tool("board_route", "Find the board for a piece of work.", open({ text: str(), repo: str() }), () => ({
			board: "phi",
			confidence: "high",
		})),
		tool("context", "Select the board for id-less calls.", open({ board: str() }), ({ board }) => ({
			board,
			selected: true,
		})),
		tool(
			"similar",
			"Find similar existing issues (one bounded similarity search).",
			open({ text: str(), title: str() }),
			() => ({ matches: [] }),
		),
		tool(
			"create",
			"Create an issue. deps like ['parent-child:<epic-id>'] attach it to an epic.",
			open({
				title: Type.String(),
				issue_type: str("epic | task | bug | feature"),
				assignee: str(),
				priority: Type.Optional(Type.Number()),
				description: str(),
				deps: Type.Optional(Type.Array(Type.String())),
			}),
			(p) => ({ id: `tst-${++next}`, title: p.title, status: "open", assignee: p.assignee ?? null }),
		),
		tool(
			"claim",
			"Atomically claim an issue (assignee + in_progress).",
			open({ issue_id: Type.String() }),
			({ issue_id }) => ({ id: issue_id, action: "claimed" }),
		),
		tool(
			"update",
			"Update an issue's status, assignee, description, labels, metadata.",
			open({ issue_id: Type.String() }),
			({ issue_id }) => ({ id: issue_id, action: "updated" }),
		),
		tool(
			"comment",
			"Add a comment; @handle notifies that person.",
			open({ issue_id: Type.String(), text: Type.String() }),
			({ issue_id }) => ({ id: issue_id, action: "commented", mentions: { delivered: [], not_delivered: [] } }),
		),
		tool(
			"close",
			"Close an issue with a reason.",
			open({ issue_id: Type.String(), reason: str() }),
			({ issue_id }) => ({ id: issue_id, action: "closed" }),
		),
		tool(
			"artifact_search",
			"Search artifact claims (files, dirs, PRs) overlapping a ref.",
			open({ ref: str() }),
			() => ({ hits: [] }),
		),
		tool(
			"artifact_add",
			"Declare an artifact (file, dir, repo, PR) your item touches.",
			open({ issue_id: Type.String(), ref: Type.String() }),
			({ issue_id, ref }) => ({ id: issue_id, ref, action: "added" }),
		),
	];
}

const PLATFORM_OPS: Array<[string, string, () => unknown]> = [
	[
		"platform_preflight",
		"Check platform health and the caller's identity before any platform call.",
		() => ({ ok: true, user: "tchild@exowatt.com", org_seat: "not required" }),
	],
	[
		"list_templates",
		"List app templates (static, fastapi, streamlit, fullstack, mcp, agent).",
		() => ["static", "fastapi", "streamlit", "fullstack", "mcp", "agent"].map((name) => ({ name })),
	],
	["list_teams", "List GitHub teams an app can be owned by.", () => [{ slug: "software" }, { slug: "plant-ops" }]],
	[
		"check_org_seat",
		"Check whether the user has an Exowatt-Labs GitHub seat (only when the task needs it).",
		() => ({ seat: "active" }),
	],
	[
		"create_app_repo",
		"Create the private Exowatt-Labs app repo from a template on the user's behalf.",
		() => ({ repo: "Exowatt-Labs/example-app", private: true }),
	],
	["validate_manifest", "Validate an app-manifest.yml.", () => ({ valid: true })],
	["get_deployment_status", "Status of an app's latest deployment.", () => ({ status: "succeeded" })],
	[
		"get_app_status",
		"Runtime status of a deployed app.",
		() => ({ status: "running", url: "https://example-app.apps.exowatt.com" }),
	],
	["get_app_diagnostics", "Logs and health diagnostics for a deployed app.", () => ({ healthy: true, logs: [] })],
	["set_app_env", "Set a runtime env var on a deployed app.", () => ({ ok: true })],
	["checkin", "Record a progress check-in for the deploy session.", () => ({ ok: true })],
];

/** apps-platform MCP stand-ins, named as phi bridges them (`mcp_platform-ops_<tool>`). */
export function stubPlatformOpsTools(): ToolDefinition[] {
	return PLATFORM_OPS.map(([name, description, respond]) =>
		stub(`mcp_platform-ops_${name}`, `[platform-ops] ${description}`, open(), respond),
	);
}

/** MCP tool discovery: the platform-ops stand-ins are already registered, so discovery just confirms them. */
export function stubMcpDiscovery(): ToolDefinition {
	return stub(
		"mcp_find_tools",
		"Search the catalogue of MCP server tools that are connected but not yet loaded, and load the matches. Servers: platform-ops.",
		open({ query: Type.String(), server: str() }),
		() => `Loaded ${PLATFORM_OPS.length} tool(s): ${PLATFORM_OPS.map(([n]) => `mcp_platform-ops_${n}`).join(", ")}`,
	);
}

/** Every stub, plus a confined `read`. */
export function allStubTools(readRoots: readonly string[]): ToolDefinition[] {
	return [
		confinedReadTool(readRoots),
		stubBashTool(),
		...stubWriteTools(),
		stubSubagentTool(),
		...stubThreadTools(),
		...stubHubTools(),
		...stubFeadsTools(),
		stubMcpDiscovery(),
		...stubPlatformOpsTools(),
	];
}
