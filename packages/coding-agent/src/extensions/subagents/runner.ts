/**
 * Child-process runner for the subagents extension.
 *
 * Each run spawns a fresh phi process in `--mode json -p --no-session` and
 * consumes its event stream line by line, mutating a `SubagentRunSnapshot`
 * in place: usage totals, current activity, a distilled timeline, and the
 * final assistant text. `onChange` fires after every meaningful event so the
 * caller can throttle UI updates however it likes.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Message, Usage } from "@earendil-works/pi-ai";
import { describeToolCall, truncateText } from "./format.ts";
import type { SubagentRunSnapshot, SubagentTimelineItem } from "./types.ts";

const MAX_TIMELINE_ITEMS = 160;
const MAX_TEXT_SNIPPET_CHARS = 400;
const MAX_FINAL_TEXT_BYTES = 50 * 1024;
const MAX_STDERR_TAIL_CHARS = 2000;

export interface RunProcessOptions {
	defaultCwd: string;
	/** The run to mutate. Must be in "pending" status. */
	run: SubagentRunSnapshot;
	/** `provider/modelId[:thinking]` passed to the child's --model. Undefined = child default. */
	modelArg?: string;
	/** Tool names restriction for the child (--tools). */
	tools?: string[];
	/** Appended system prompt (from a named agent definition). */
	systemPrompt?: string;
	signal?: AbortSignal;
	/** Fired after every event that changed the run. */
	onChange: () => void;
	/** Accumulates the child's raw assistant usage for parent-session accounting. */
	groupUsage: Usage;
	env?: Record<string, string>;
	/** Generic hook invoked before spawn; returned values are merged into env. */
	onSpawn?: (
		env: Record<string, string>,
	) => Promise<Record<string, string> | undefined> | Record<string, string> | undefined;
}

export function accumulateUsage(target: Usage, source: Usage): void {
	target.input += source.input || 0;
	target.output += source.output || 0;
	target.cacheRead += source.cacheRead || 0;
	target.cacheWrite += source.cacheWrite || 0;
	target.totalTokens += source.totalTokens || 0;
	target.cost.input += source.cost?.input || 0;
	target.cost.output += source.cost?.output || 0;
	target.cost.cacheRead += source.cost?.cacheRead || 0;
	target.cost.cacheWrite += source.cost?.cacheWrite || 0;
	target.cost.total += source.cost?.total || 0;
}

export function newUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

async function writePromptToTempFile(name: string, prompt: string): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	const safeName = name.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
	await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	return { dir: tmpDir, filePath };
}

/**
 * Resolve how to launch a child phi. When running from source or an installed
 * script, re-invoke the same entry point; from a compiled binary, re-invoke
 * the binary; otherwise fall back to `pi` on PATH.
 */
function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}

	return { command: "pi", args };
}

function pushTimeline(run: SubagentRunSnapshot, item: SubagentTimelineItem): void {
	run.timeline.push(item);
	if (run.timeline.length > MAX_TIMELINE_ITEMS) {
		run.timeline.splice(0, run.timeline.length - MAX_TIMELINE_ITEMS);
		run.timelineDropped++;
	}
}

function capTextBytes(text: string, maxBytes: number, suffix: string): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	const suffixBytes = Buffer.byteLength(suffix, "utf8");
	let truncated = text.slice(0, Math.max(0, maxBytes - suffixBytes));
	while (Buffer.byteLength(truncated, "utf8") + suffixBytes > maxBytes) {
		truncated = truncated.slice(0, -1);
	}
	return `${truncated}${suffix}`;
}

function capFinalText(text: string): string {
	return capTextBytes(text, MAX_FINAL_TEXT_BYTES, "\n\n[Final output truncated at 50KB]");
}

/**
 * Execute one subagent run. Never throws: failures (including abort) are
 * recorded on the run snapshot.
 */
export async function executeRun(options: RunProcessOptions): Promise<void> {
	const { run, onChange, groupUsage } = options;

	const args: string[] = ["--mode", "json", "-p", "--no-session"];
	if (options.modelArg) args.push("--model", options.modelArg);
	if (options.tools && options.tools.length > 0) args.push("--tools", options.tools.join(","));

	let tmpPromptDir: string | null = null;

	run.status = "running";
	run.startedAt = Date.now();
	run.activity = "starting";
	onChange();

	// Tool timeline items by child toolCallId, so completion events can flag errors.
	const pendingToolItems = new Map<string, Extract<SubagentTimelineItem, { kind: "tool" }>>();
	let wasAborted = false;

	const handleEvent = (event: Record<string, unknown>): void => {
		switch (event.type) {
			case "tool_execution_start": {
				const toolName = (event.toolName as string) || "tool";
				const toolArgs = (event.args ?? {}) as Record<string, unknown>;
				const detail = describeToolCall(toolName, toolArgs);
				const item: Extract<SubagentTimelineItem, { kind: "tool" }> = { kind: "tool", name: toolName, detail };
				pushTimeline(run, item);
				if (typeof event.toolCallId === "string") pendingToolItems.set(event.toolCallId, item);
				run.usage.toolCalls++;
				run.activity = detail;
				onChange();
				return;
			}
			case "tool_execution_end": {
				if (event.isError === true && typeof event.toolCallId === "string") {
					const item = pendingToolItems.get(event.toolCallId);
					if (item) item.isError = true;
				}
				if (typeof event.toolCallId === "string") pendingToolItems.delete(event.toolCallId);
				onChange();
				return;
			}
			case "message_end": {
				const message = event.message as Message | undefined;
				if (!message || message.role !== "assistant") return;
				run.usage.turns++;
				const usage = message.usage;
				if (usage) {
					run.usage.input += usage.input || 0;
					run.usage.output += usage.output || 0;
					run.usage.cacheRead += usage.cacheRead || 0;
					run.usage.cacheWrite += usage.cacheWrite || 0;
					run.usage.cost += usage.cost?.total || 0;
					run.usage.contextTokens = usage.totalTokens || run.usage.contextTokens;
					accumulateUsage(groupUsage, usage);
				}
				if (!run.model && message.model) run.model = message.model;
				if (message.stopReason) run.stopReason = message.stopReason;
				if (message.errorMessage) run.errorMessage = message.errorMessage;
				for (const part of message.content) {
					if (part.type === "text" && part.text.trim()) {
						pushTimeline(run, { kind: "text", text: truncateText(part.text.trim(), MAX_TEXT_SNIPPET_CHARS) });
						run.finalText = capFinalText(part.text.trim());
					}
				}
				run.activity = "thinking";
				onChange();
				return;
			}
			default:
				return;
		}
	};

	try {
		if (options.systemPrompt?.trim()) {
			const tmp = await writePromptToTempFile(run.name, options.systemPrompt);
			tmpPromptDir = tmp.dir;
			args.push("--append-system-prompt", tmp.filePath);
		}

		args.push(`Task: ${run.task}`);

		const invocation = getPiInvocation(args);
		const spawnEnv: Record<string, string> = { ...process.env, ...options.env } as Record<string, string>;
		const contributedEnv = await options.onSpawn?.(spawnEnv);
		if (contributedEnv) Object.assign(spawnEnv, contributedEnv);
		const exitCode = await new Promise<number>((resolve) => {
			const proc = spawn(invocation.command, invocation.args, {
				cwd: options.run.cwd ?? options.defaultCwd,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
				env: spawnEnv,
			});
			run.pid = proc.pid;
			let buffer = "";

			const processLine = (line: string) => {
				if (!line.trim()) return;
				let event: Record<string, unknown>;
				try {
					event = JSON.parse(line) as Record<string, unknown>;
				} catch {
					return;
				}
				handleEvent(event);
			};

			proc.stdout.on("data", (data) => {
				buffer += data.toString();
				const lines = buffer.split("\n");
				buffer = lines.pop() || "";
				for (const line of lines) processLine(line);
			});

			proc.stderr.on("data", (data) => {
				run.stderrTail = ((run.stderrTail ?? "") + data.toString()).slice(-MAX_STDERR_TAIL_CHARS);
			});

			proc.on("close", (code) => {
				if (buffer.trim()) processLine(buffer);
				resolve(code ?? 0);
			});

			proc.on("error", (error) => {
				run.errorMessage = run.errorMessage ?? `Failed to spawn subagent process: ${error.message}`;
				resolve(1);
			});

			if (options.signal) {
				const killProc = () => {
					wasAborted = true;
					proc.kill("SIGTERM");
					setTimeout(() => {
						if (!proc.killed) proc.kill("SIGKILL");
					}, 5000);
				};
				if (options.signal.aborted) killProc();
				else options.signal.addEventListener("abort", killProc, { once: true });
			}
		});

		run.exitCode = exitCode;
		if (wasAborted) {
			run.status = "aborted";
			run.activity = "aborted";
		} else if (exitCode !== 0 || run.stopReason === "error" || run.stopReason === "aborted") {
			run.status = "failed";
			run.activity = "failed";
		} else {
			run.status = "done";
			run.activity = "done";
		}
	} catch (error) {
		run.status = "failed";
		run.activity = "failed";
		run.errorMessage = error instanceof Error ? error.message : String(error);
	} finally {
		run.endedAt = Date.now();
		if (tmpPromptDir) {
			try {
				fs.rmSync(tmpPromptDir, { recursive: true, force: true });
			} catch {
				/* ignore */
			}
		}
		onChange();
	}
}

/** The text a failed or finished run contributes back to the parent LLM. */
export function runOutputForModel(run: SubagentRunSnapshot): string {
	if (run.status !== "failed" && run.status !== "aborted") return run.finalText || "(no output)";

	const error =
		run.errorMessage ||
		run.stderrTail ||
		(run.exitCode !== undefined ? `process exited with code ${run.exitCode}` : "run ended without an error message");
	const sections = [`## Run failed: ${error}`];
	if (run.finalText) {
		sections.push("## Partial output before failure (preserved — the run did real work before dying)", run.finalText);
	}
	if (run.timeline.length > 0) {
		const trail = run.timeline.slice(-20).map((item) => {
			if (item.kind === "tool") return `- tool ${item.name}${item.isError ? " [error]" : ""}: ${item.detail}`;
			return `- text: ${item.text}`;
		});
		sections.push("## Recent activity before failure", trail.join("\n"));
	}
	return capTextBytes(sections.join("\n\n"), MAX_FINAL_TEXT_BYTES, "\n\n[Failure report truncated at 50KB]");
}

export async function mapWithConcurrencyLimit<TIn, TOut>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results: TOut[] = new Array(items.length);
	let nextIndex = 0;
	const workers = new Array(limit).fill(null).map(async () => {
		while (true) {
			const current = nextIndex++;
			if (current >= items.length) return;
			results[current] = await fn(items[current], current);
		}
	});
	await Promise.all(workers);
	return results;
}
