import { type Static, Type } from "typebox";
import type { AgentHarnessTool } from "../types.ts";
import { getOrThrow } from "../types.ts";
import { withFileMutationQueue } from "./file-mutation-queue.ts";
import { resolveToolPath } from "./path-utils.ts";
import type { ExecutionToolContext } from "./tool-context.ts";

const writeSchema = Type.Object({
	path: Type.String({ description: "Path to the file to write (relative or absolute)" }),
	content: Type.String({ description: "Content to write to the file" }),
	mode: Type.Optional(
		Type.Union([Type.Literal("overwrite"), Type.Literal("append")], {
			description:
				'Write mode: "overwrite" replaces the file; "append" adds content to the end (default: "overwrite")',
			default: "overwrite",
		}),
	),
});

export type WriteToolInput = Static<typeof writeSchema>;

export function createWriteTool<TContext extends ExecutionToolContext = ExecutionToolContext>(): AgentHarnessTool<
	TContext,
	typeof writeSchema,
	undefined
> {
	return {
		name: "write",
		label: "write",
		description:
			'Write content to a file. By default, creates or overwrites the file; set mode to "append" to add content to the end. Automatically creates parent directories. For large files, do not emit one giant write: the response can hit the output token limit and the call will be rejected. Write the first chunk with mode "overwrite" (default), then continue with mode "append" in subsequent calls.',
		parameters: writeSchema,
		async execute(_toolCallId, { path, content, mode = "overwrite" }, signal, _onUpdate, { env }) {
			const absolutePath = await resolveToolPath(env, path, signal);
			return withFileMutationQueue(env, absolutePath, async () => {
				if (signal?.aborted) throw new Error("Operation aborted");
				if (mode === "append") {
					getOrThrow(await env.appendFile(absolutePath, content, signal));
				} else {
					getOrThrow(await env.writeFile(absolutePath, content, signal));
				}
				if (signal?.aborted) throw new Error("Operation aborted");
				return {
					content: [{ type: "text", text: `Successfully wrote ${content.length} bytes to ${path}` }],
					details: undefined,
				};
			});
		},
	};
}
