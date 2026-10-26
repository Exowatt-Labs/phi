import { createAssistantMessageEventStream, fauxAssistantMessage, type UserMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { Agent, type AgentLoopConfig, runAgentLoop, runAgentLoopContinue, type StreamFn } from "../src/index.ts";

const prompt: UserMessage = { role: "user", content: "original", timestamp: 1 };
const transformed: UserMessage = { role: "user", content: "transformed", timestamp: 1 };
const converted: UserMessage = { role: "user", content: "converted", timestamp: 1 };

const streamFn: StreamFn = () => {
	const stream = createAssistantMessageEventStream();
	stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage("answer") });
	return stream;
};

describe("provider dispatch hook", () => {
	for (const entryPoint of ["Agent.prompt", "Agent.continue", "runAgentLoop", "runAgentLoopContinue"] as const) {
		it(`receives provider-ready context after auth and before streaming through ${entryPoint}`, async () => {
			const calls: string[] = [];
			const controller = new AbortController();
			let requestSignal: AbortSignal | undefined;
			const agent = new Agent({ streamFn, initialState: { systemPrompt: "system", messages: [prompt] } });
			const config: AgentLoopConfig = {
				model: agent.state.model,
				transformContext: async () => {
					calls.push("transform");
					return [transformed];
				},
				convertToLlm: async (messages) => {
					expect(messages).toEqual([transformed]);
					calls.push("convert");
					return [converted];
				},
				getApiKey: async () => {
					calls.push("auth");
					await Promise.resolve();
					return "resolved-key";
				},
				onProviderDispatch: (context, signal) => {
					expect(context).toMatchObject({ systemPrompt: "system", messages: [converted] });
					requestSignal = signal;
					calls.push("dispatch");
				},
			};
			const dispatchStream: StreamFn = (model, context, options) => {
				expect(calls).toEqual(["transform", "convert", "auth", "dispatch"]);
				expect(options?.apiKey).toBe("resolved-key");
				expect(options?.signal).toBe(requestSignal);
				calls.push("stream");
				return streamFn(model, context, options);
			};

			if (entryPoint === "Agent.prompt" || entryPoint === "Agent.continue") {
				const configuredAgent = new Agent({
					initialState: { systemPrompt: "system", messages: [prompt] },
					transformContext: config.transformContext,
					convertToLlm: config.convertToLlm,
					getApiKey: config.getApiKey,
					onProviderDispatch: config.onProviderDispatch,
					streamFn: dispatchStream,
				});
				if (entryPoint === "Agent.prompt") await configuredAgent.prompt(prompt);
				else await configuredAgent.continue();
				expect(requestSignal).toBeInstanceOf(AbortSignal);
				expect(configuredAgent.state.errorMessage).toBeUndefined();
			} else {
				const context = { systemPrompt: "system", messages: [prompt] };
				if (entryPoint === "runAgentLoop") {
					await runAgentLoop([prompt], context, config, () => {}, controller.signal, dispatchStream);
				} else {
					await runAgentLoopContinue(context, config, () => {}, controller.signal, dispatchStream);
				}
				expect(requestSignal).toBe(controller.signal);
			}
			expect(calls).toEqual(["transform", "convert", "auth", "dispatch", "stream"]);
		});
	}

	it("does not report dispatch when API-key resolution fails", async () => {
		let dispatched = false;
		const agent = new Agent({
			streamFn,
			getApiKey: async () => {
				throw new Error("auth unavailable");
			},
			onProviderDispatch: () => {
				dispatched = true;
			},
		});

		await agent.prompt(prompt);

		expect(dispatched).toBe(false);
		expect(agent.state.errorMessage).toBe("auth unavailable");
	});
});
