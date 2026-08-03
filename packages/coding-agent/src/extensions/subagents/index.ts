/**
 * Built-in `subagents` extension: first-class, high-visibility subagents.
 *
 * Registers the `subagent` tool (single / parallel / chain execution of child
 * phi processes with isolated context), a live dashboard widget + footer
 * status while any subagent is running, rich transcript rendering with
 * per-agent model / tokens / cost / context tracking, and a `/subagents`
 * command that snapshots the board into the transcript.
 *
 * Tasks can name a discovered agent (`~/.pi/agent/agents/*.md` or
 * `.pi/agents/*.md`), name a model directly (`exowatt/luna:max`), or inherit
 * the parent session's model. Child usage is reported back on the tool result
 * so subagent spend is part of the parent session totals.
 */

import { StringEnum } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { parseModelPattern } from "../../core/model-resolver.ts";
import { type AgentConfig, discoverAgents } from "./agents.ts";
import { SubagentDashboard } from "./dashboard.ts";
import { shortModelLabel, truncateText } from "./format.ts";
import { buildBoardLines, buildTotalsRow, renderSubagentCall, renderSubagentResult } from "./render.ts";
import { executeRun, mapWithConcurrencyLimit, newUsage, runOutputForModel } from "./runner.ts";
import {
	type AgentScope,
	isRunActive,
	isRunFailed,
	newUsageTotals,
	type SubagentMode,
	type SubagentRunSnapshot,
	type SubagentToolDetails,
} from "./types.ts";

const MAX_PARALLEL_TASKS = 24;
const DEFAULT_CONCURRENCY = 6;
const MAX_CONCURRENCY = 12;
const PER_TASK_OUTPUT_CAP = 50 * 1024;
const UPDATE_THROTTLE_MS = 100;

const TaskItem = Type.Object({
	task: Type.String({ description: "Task to delegate to the subagent" }),
	name: Type.Optional(Type.String({ description: "Short display name for this subagent (e.g. 'ws-a')" })),
	agent: Type.Optional(Type.String({ description: "Named agent definition to use" })),
	model: Type.Optional(
		Type.String({ description: 'Model override as "provider/modelId" with optional ":thinkingLevel" suffix' }),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the subagent process" })),
});

const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Which agent directories named agents come from. Default: "user".',
	default: "user",
});

const SubagentParams = Type.Object({
	task: Type.Optional(Type.String({ description: "Task to delegate (single mode)" })),
	name: Type.Optional(Type.String({ description: "Display name for the subagent (single mode)" })),
	agent: Type.Optional(Type.String({ description: "Named agent to invoke (single mode)" })),
	model: Type.Optional(
		Type.String({
			description: 'Model as "provider/modelId[:thinkingLevel]" (single mode). Omit to inherit the session model.',
		}),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory (single mode)" })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: `Tasks to run in parallel (max ${MAX_PARALLEL_TASKS})` })),
	chain: Type.Optional(
		Type.Array(TaskItem, {
			description: "Tasks to run sequentially; {previous} in a task is replaced with the prior step's output",
		}),
	),
	concurrency: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: MAX_CONCURRENCY,
			description: `Max parallel processes for tasks mode (default ${DEFAULT_CONCURRENCY})`,
		}),
	),
	agentScope: Type.Optional(AgentScopeSchema),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({ description: "Prompt before running project-local agents. Default: true.", default: true }),
	),
});

interface TaskInput {
	task: string;
	name?: string;
	agent?: string;
	model?: string;
	cwd?: string;
}

interface PreparedRun {
	run: SubagentRunSnapshot;
	modelArg?: string;
	tools?: string[];
	systemPrompt?: string;
}

function uniquifyNames(runs: SubagentRunSnapshot[]): void {
	const seen = new Map<string, number>();
	for (const run of runs) {
		const count = (seen.get(run.name) ?? 0) + 1;
		seen.set(run.name, count);
		if (count > 1) run.name = `${run.name} #${count}`;
	}
}

/** Resolve one task input into a launchable run, or an error string. */
function prepareRun(
	item: TaskInput,
	index: number,
	step: number | undefined,
	agents: AgentConfig[],
	ctx: ExtensionContext,
): PreparedRun | string {
	let agent: AgentConfig | undefined;
	if (item.agent) {
		agent = agents.find((a) => a.name === item.agent);
		if (!agent) {
			const available = agents.map((a) => `"${a.name}"`).join(", ") || "none";
			return `Unknown agent "${item.agent}". Available agents: ${available}. Tasks can also set "model" directly instead of naming an agent.`;
		}
	}

	const run: SubagentRunSnapshot = {
		id: `task-${index + 1}`,
		name: item.name ?? agent?.name ?? `task-${index + 1}`,
		agentName: agent?.name,
		agentSource: agent?.source ?? "none",
		task: item.task,
		cwd: item.cwd,
		step,
		status: "pending",
		usage: newUsageTotals(),
		timeline: [],
		timelineDropped: 0,
		finalText: "",
	};

	const modelSpec = item.model ?? agent?.model;
	if (modelSpec) {
		const available = ctx.modelRegistry.getAvailable();
		const parsed = parseModelPattern(modelSpec, available, { allowInvalidThinkingLevelFallback: false });
		if (!parsed.model) {
			return `Unknown model "${modelSpec}". Use "provider/modelId" with an optional ":thinkingLevel" suffix (off, minimal, low, medium, high, xhigh, max).`;
		}
		const suffix = parsed.thinkingLevel ? `:${parsed.thinkingLevel}` : "";
		run.model = `${parsed.model.provider}/${parsed.model.id}`;
		run.thinkingLevel = parsed.thinkingLevel;
		run.contextWindow = parsed.model.contextWindow;
		run.modelLabel = shortModelLabel(run.model, parsed.thinkingLevel);
		if (!item.name && !agent) run.name = run.modelLabel ?? run.name;
		return { run, modelArg: `${run.model}${suffix}`, tools: agent?.tools, systemPrompt: agent?.systemPrompt };
	}

	// No explicit model: inherit the parent session's current model.
	if (ctx.model) {
		const level = ctx.thinkingLevel && ctx.thinkingLevel !== "off" ? ctx.thinkingLevel : undefined;
		run.model = `${ctx.model.provider}/${ctx.model.id}`;
		run.thinkingLevel = level;
		run.contextWindow = ctx.model.contextWindow;
		run.modelLabel = shortModelLabel(run.model, level);
		return {
			run,
			modelArg: `${run.model}${level ? `:${level}` : ""}`,
			tools: agent?.tools,
			systemPrompt: agent?.systemPrompt,
		};
	}

	return { run, tools: agent?.tools, systemPrompt: agent?.systemPrompt };
}

function capTaskOutput(output: string): string {
	const byteLength = Buffer.byteLength(output, "utf8");
	if (byteLength <= PER_TASK_OUTPUT_CAP) return output;
	let truncated = output.slice(0, PER_TASK_OUTPUT_CAP);
	while (Buffer.byteLength(truncated, "utf8") > PER_TASK_OUTPUT_CAP) {
		truncated = truncated.slice(0, -1);
	}
	return `${truncated}\n\n[Output truncated: ${byteLength - Buffer.byteLength(truncated, "utf8")} bytes omitted. Details are preserved in the tool result.]`;
}

export default function subagentsExtension(pi: ExtensionAPI): void {
	const dashboard = new SubagentDashboard();

	pi.on("session_start", (_event, ctx) => {
		dashboard.attach(ctx.ui);
	});

	pi.on("session_shutdown", () => {
		dashboard.dispose();
	});

	pi.registerTool<typeof SubagentParams, SubagentToolDetails>({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate tasks to subagents running in isolated child processes with fresh context.",
			"Modes: single (task at top level), parallel (tasks array), chain (sequential; {previous} placeholder carries the prior step's output).",
			'Each task can use a named agent definition ("agent"), a direct model reference ("model": "provider/modelId[:thinkingLevel]"), or neither to inherit the session model.',
			"Give every task a short descriptive name so the live dashboard is readable.",
			"Progress, per-agent token/cost/context usage and a step timeline are shown live and preserved in the result.",
		].join(" "),
		promptSnippet: "Delegate independent tasks to parallel subagents with isolated context",
		promptGuidelines: [
			"Use subagent with a tasks array to parallelize independent chunks of work, or a single task to isolate large exploration from this context. Give each task a short name and a self-contained prompt; results come back as each agent's final answer.",
			"Do not use subagent for small edits or questions you can handle directly — the child process has none of this conversation's context.",
		],
		parameters: SubagentParams,

		async execute(toolCallId, params, signal, onUpdate, ctx) {
			dashboard.attach(ctx.ui);

			const agentScope: AgentScope = params.agentScope ?? "user";
			const discovery = discoverAgents(ctx.cwd, agentScope);

			const hasChain = (params.chain?.length ?? 0) > 0;
			const hasTasks = (params.tasks?.length ?? 0) > 0;
			const hasSingle = Boolean(params.task);
			const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle);

			const mode: SubagentMode = hasChain ? "chain" : hasTasks ? "parallel" : "single";
			const makeDetails = (runs: SubagentRunSnapshot[]): SubagentToolDetails => ({
				mode,
				agentScope,
				projectAgentsDir: discovery.projectAgentsDir,
				runs,
			});

			const fail = (text: string): AgentToolResult<SubagentToolDetails> => ({
				content: [{ type: "text", text }],
				details: makeDetails([]),
			});

			if (modeCount !== 1) {
				const available = discovery.agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
				return fail(
					`Provide exactly one mode: "task" (single), "tasks" (parallel), or "chain" (sequential). Available agents: ${available}`,
				);
			}

			const items: TaskInput[] = hasChain
				? (params.chain as TaskInput[])
				: hasTasks
					? (params.tasks as TaskInput[])
					: [
							{
								task: params.task as string,
								name: params.name,
								agent: params.agent,
								model: params.model,
								cwd: params.cwd,
							},
						];

			if (items.length > MAX_PARALLEL_TASKS) {
				return fail(`Too many tasks (${items.length}). Max is ${MAX_PARALLEL_TASKS}.`);
			}

			// Prepare all runs up front so a bad agent/model fails before anything spawns.
			const prepared: PreparedRun[] = [];
			for (let i = 0; i < items.length; i++) {
				const result = prepareRun(items[i], i, hasChain ? i + 1 : undefined, discovery.agents, ctx);
				if (typeof result === "string") return fail(`Task ${i + 1}: ${result}`);
				prepared.push(result);
			}
			const runs = prepared.map((p) => p.run);
			uniquifyNames(runs);

			// Project agents are repo-controlled code paths: confirm before running them.
			if (
				(agentScope === "project" || agentScope === "both") &&
				(params.confirmProjectAgents ?? true) &&
				ctx.hasUI
			) {
				const projectAgents = runs
					.filter((run) => run.agentSource === "project")
					.map((run) => run.agentName)
					.filter((name, i, arr): name is string => name !== undefined && arr.indexOf(name) === i);
				if (projectAgents.length > 0) {
					const ok = await ctx.ui.confirm(
						"Run project-local agents?",
						`Agents: ${projectAgents.join(", ")}\nSource: ${discovery.projectAgentsDir ?? "(unknown)"}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
					);
					if (!ok) return fail("Canceled: project-local agents not approved.");
				}
			}

			const groupUsage = newUsage();
			dashboard.register(toolCallId, mode, runs);

			// Throttled live updates: dashboard immediately, transcript at most every 100ms.
			let updateTimer: ReturnType<typeof setTimeout> | undefined;
			let lastUpdateAt = 0;
			const emitTranscriptUpdate = () => {
				if (!onUpdate) return;
				lastUpdateAt = Date.now();
				const running = runs.filter(isRunActive).length;
				const done = runs.length - running;
				onUpdate({
					content: [{ type: "text", text: `Subagents: ${done}/${runs.length} done, ${running} running` }],
					details: makeDetails(runs),
				});
			};
			const onChange = () => {
				dashboard.update();
				if (!onUpdate) return;
				const elapsed = Date.now() - lastUpdateAt;
				if (elapsed >= UPDATE_THROTTLE_MS) {
					emitTranscriptUpdate();
				} else if (!updateTimer) {
					updateTimer = setTimeout(() => {
						updateTimer = undefined;
						emitTranscriptUpdate();
					}, UPDATE_THROTTLE_MS - elapsed);
				}
			};

			try {
				if (mode === "chain") {
					let previousOutput = "";
					for (let i = 0; i < prepared.length; i++) {
						const step = prepared[i];
						step.run.task = step.run.task.replace(/\{previous\}/g, previousOutput);
						await executeRun({
							defaultCwd: ctx.cwd,
							run: step.run,
							modelArg: step.modelArg,
							tools: step.tools,
							systemPrompt: step.systemPrompt,
							signal,
							onChange,
							groupUsage,
						});
						if (isRunFailed(step.run)) {
							for (let j = i + 1; j < prepared.length; j++) {
								prepared[j].run.status = "aborted";
								prepared[j].run.activity = "skipped: previous step failed";
							}
							onChange();
							return {
								content: [
									{
										type: "text",
										text: `Chain stopped at step ${i + 1} (${step.run.name}): ${runOutputForModel(step.run)}`,
									},
								],
								details: makeDetails(runs),
								usage: groupUsage,
							};
						}
						previousOutput = step.run.finalText;
					}
					return {
						content: [{ type: "text", text: runOutputForModel(prepared[prepared.length - 1].run) }],
						details: makeDetails(runs),
						usage: groupUsage,
					};
				}

				if (mode === "parallel") {
					const concurrency = params.concurrency ?? DEFAULT_CONCURRENCY;
					await mapWithConcurrencyLimit(prepared, concurrency, async (step) => {
						await executeRun({
							defaultCwd: ctx.cwd,
							run: step.run,
							modelArg: step.modelArg,
							tools: step.tools,
							systemPrompt: step.systemPrompt,
							signal,
							onChange,
							groupUsage,
						});
					});

					const succeeded = runs.filter((run) => !isRunFailed(run)).length;
					const sections = runs.map((run) => {
						const status = isRunFailed(run)
							? `failed${run.stopReason && run.stopReason !== "stop" ? ` (${run.stopReason})` : ""}`
							: "completed";
						return `### [${run.name}] ${status}\n\n${capTaskOutput(runOutputForModel(run))}`;
					});
					return {
						content: [
							{
								type: "text",
								text: `Parallel: ${succeeded}/${runs.length} succeeded\n\n${sections.join("\n\n---\n\n")}`,
							},
						],
						details: makeDetails(runs),
						usage: groupUsage,
					};
				}

				const single = prepared[0];
				await executeRun({
					defaultCwd: ctx.cwd,
					run: single.run,
					modelArg: single.modelArg,
					tools: single.tools,
					systemPrompt: single.systemPrompt,
					signal,
					onChange,
					groupUsage,
				});
				if (isRunFailed(single.run)) {
					return {
						content: [
							{
								type: "text",
								text: `Subagent ${single.run.status}: ${runOutputForModel(single.run)}`,
							},
						],
						details: makeDetails(runs),
						usage: groupUsage,
					};
				}
				return {
					content: [{ type: "text", text: runOutputForModel(single.run) }],
					details: makeDetails(runs),
					usage: groupUsage,
				};
			} finally {
				if (updateTimer) clearTimeout(updateTimer);
				dashboard.complete(toolCallId);
			}
		},

		renderCall(args, theme) {
			return renderSubagentCall(args, theme);
		},

		renderResult(result, options, theme) {
			return renderSubagentResult(result, options, theme);
		},
	});

	// Durable board snapshots: /subagents pins the current (or last) board into
	// the transcript so a swarm's state is inspectable after the widget clears.
	pi.registerEntryRenderer("subagents-board", (entry, _options, theme) => {
		const data = entry.data as { runs: SubagentRunSnapshot[]; capturedAt: number } | undefined;
		if (!data || data.runs.length === 0) return new Text(theme.fg("muted", "No subagent runs recorded."), 0, 0);
		const lines = buildBoardLines(data.runs, theme, data.capturedAt, { title: "subagents (snapshot)" });
		lines.push(buildTotalsRow(data.runs, theme));
		for (const run of data.runs) {
			if (isRunFailed(run) && run.errorMessage) {
				lines.push(theme.fg("error", `  ${run.name}: ${truncateText(run.errorMessage, 120)}`));
			}
		}
		return new Text(lines.join("\n"), 0, 0);
	});

	pi.registerCommand("subagents", {
		description: "Show the subagent board (live runs, or the last settled swarm)",
		handler: async (_args, ctx) => {
			dashboard.attach(ctx.ui);
			const active = dashboard.activeRuns();
			const runs = active.length > 0 ? active : dashboard.lastRuns();
			if (runs.length === 0) {
				ctx.ui.notify("No subagents have run in this session. The subagent tool starts them.", "info");
				return;
			}
			// structuredClone: pin the state as of now, even for still-running agents.
			pi.appendEntry("subagents-board", { runs: structuredClone(runs), capturedAt: Date.now() });
		},
	});
}
