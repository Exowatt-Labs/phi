import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAssistantMessageEventStream,
	type DeferredCancelOptions,
	type DeferredFetchOptions,
	InMemoryModelsStore,
	type Model,
	type Provider,
} from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRegistry } from "../src/core/model-registry.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";

function model(id: string): Model<"openai-completions"> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider: "extension-oauth",
		baseUrl: "https://example.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
	};
}

describe("extension provider model lifecycle", () => {
	function writeGatewayModels(
		tempDir: string,
		options: { provider?: string; baseUrl?: string; api?: string; modelId?: string } = {},
	): string {
		const modelsPath = join(tempDir, "models.json");
		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					[options.provider ?? "exowatt"]: {
						baseUrl: options.baseUrl ?? "https://llm.dev.exowatt.com/v1",
						apiKey: "gateway-key",
						api: options.api ?? "openai-completions",
						models: [
							{
								id: options.modelId ?? "luna",
								name: options.modelId ?? "luna",
								reasoning: true,
								input: ["text"],
							},
						],
					},
				},
			}),
		);
		return modelsPath;
	}

	it.each(["fable", "opus", "claude-opus-5", "sonnet", "haiku"])(
		"routes legacy Exowatt Claude alias %s through native Anthropic Messages for prompt caching",
		async (modelId) => {
			const tempDir = mkdtempSync(join(tmpdir(), "pi-exowatt-anthropic-cache-compat-"));
			const modelsPath = writeGatewayModels(tempDir, { modelId });
			const before = readFileSync(modelsPath, "utf8");
			try {
				const runtime = await ModelRuntime.create({
					credentials: AuthStorage.inMemory(),
					modelsStore: new InMemoryModelsStore(),
					modelsPath,
					allowModelNetwork: false,
				});
				const configured = runtime.getModel("exowatt", modelId);
				expect(configured?.api).toBe("anthropic-messages");
				expect(configured?.baseUrl).toBe("https://llm.dev.exowatt.com");
				expect(readFileSync(modelsPath, "utf8")).toBe(before);
			} finally {
				rmSync(tempDir, { recursive: true, force: true });
			}
		},
	);

	it("honors an explicit Chat Completions opt-out for a legacy Exowatt Claude alias", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-exowatt-anthropic-cache-opt-out-"));
		const modelsPath = join(tempDir, "models.json");
		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					exowatt: {
						baseUrl: "https://llm.dev.exowatt.com/v1",
						apiKey: "gateway-key",
						api: "openai-completions",
						models: [{ id: "opus", name: "opus", reasoning: true, input: ["text"] }],
						modelOverrides: { opus: { api: "openai-completions" } },
					},
				},
			}),
		);
		try {
			const runtime = await ModelRuntime.create({
				credentials: AuthStorage.inMemory(),
				modelsStore: new InMemoryModelsStore(),
				modelsPath,
				allowModelNetwork: false,
			});
			expect(runtime.getModel("exowatt", "opus")?.api).toBe("openai-completions");
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it.each(["sol", "terra", "luna", "sol-mantle", "terra-mantle", "luna-mantle"])(
		"migrates stale Exowatt gateway alias %s in memory",
		async (modelId) => {
			const tempDir = mkdtempSync(join(tmpdir(), "pi-exowatt-gateway-compat-"));
			const modelsPath = writeGatewayModels(tempDir, { modelId });
			const before = readFileSync(modelsPath, "utf8");
			try {
				const runtime = await ModelRuntime.create({
					credentials: AuthStorage.inMemory(),
					modelsStore: new InMemoryModelsStore(),
					modelsPath,
					allowModelNetwork: false,
				});
				const migrated = runtime.getModel("exowatt", modelId);
				expect(migrated?.api).toBe("openai-responses");
				expect(migrated).toMatchObject({
					contextWindow: 1_000_000,
					cost: { tiers: [{ inputTokensAbove: 272_000 }] },
					compat: {
						supportsExplicitPromptCacheMode: true,
						supportsExplicitPromptCacheBreakpoints: true,
					},
				});
				expect(readFileSync(modelsPath, "utf8")).toBe(before);
			} finally {
				rmSync(tempDir, { recursive: true, force: true });
			}
		},
	);

	it("honors an explicit Responses model-level API override before compatibility migration", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-exowatt-gateway-model-override-"));
		const modelsPath = join(tempDir, "models.json");
		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					exowatt: {
						baseUrl: "https://llm.dev.exowatt.com/v1",
						apiKey: "gateway-key",
						api: "openai-completions",
						models: [{ id: "luna", name: "luna", reasoning: true, input: ["text"] }],
						modelOverrides: { luna: { api: "openai-responses" } },
					},
				},
			}),
		);
		try {
			const runtime = await ModelRuntime.create({
				credentials: AuthStorage.inMemory(),
				modelsStore: new InMemoryModelsStore(),
				modelsPath,
				allowModelNetwork: false,
			});
			expect(runtime.getModel("exowatt", "luna")?.api).toBe("openai-responses");
			expect(runtime.getModel("exowatt", "luna")?.compat).toBeUndefined();
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("honors an explicit Chat Completions model-level API opt-out", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-exowatt-gateway-model-opt-out-"));
		const modelsPath = join(tempDir, "models.json");
		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					exowatt: {
						baseUrl: "https://llm.dev.exowatt.com/v1",
						apiKey: "gateway-key",
						api: "openai-completions",
						models: [{ id: "luna", name: "luna", reasoning: true, input: ["text"] }],
						modelOverrides: { luna: { api: "openai-completions" } },
					},
				},
			}),
		);
		try {
			const runtime = await ModelRuntime.create({
				credentials: AuthStorage.inMemory(),
				modelsStore: new InMemoryModelsStore(),
				modelsPath,
				allowModelNetwork: false,
			});
			expect(runtime.getModel("exowatt", "luna")?.api).toBe("openai-completions");
			expect(runtime.getModel("exowatt", "luna")?.compat).toBeUndefined();
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("preserves explicit cache compatibility opt-outs", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-exowatt-gateway-cache-opt-out-"));
		const modelsPath = join(tempDir, "models.json");
		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					exowatt: {
						baseUrl: "https://llm.dev.exowatt.com/v1",
						apiKey: "gateway-key",
						api: "openai-completions",
						compat: { supportsExplicitPromptCacheMode: false },
						models: [{ id: "luna", name: "luna", reasoning: true, input: ["text"] }],
					},
				},
			}),
		);
		try {
			const runtime = await ModelRuntime.create({
				credentials: AuthStorage.inMemory(),
				modelsStore: new InMemoryModelsStore(),
				modelsPath,
				allowModelNetwork: false,
			});
			const migrated = runtime.getModel("exowatt", "luna");
			expect(migrated?.api).toBe("openai-responses");
			expect(migrated?.compat).toMatchObject({
				supportsExplicitPromptCacheMode: false,
				supportsExplicitPromptCacheBreakpoints: false,
			});
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it.each([
		[
			"sol",
			{ input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0 },
			{ input: 11, output: 49.5, cacheRead: 1.1, cacheWrite: 13.75 },
		],
		[
			"terra",
			{ input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 },
			{ input: 4.4, output: 19.8, cacheRead: 0.44, cacheWrite: 5.5 },
		],
		[
			"luna",
			{ input: 0.1, output: 0.6, cacheRead: 0.01, cacheWrite: 0 },
			{ input: 0.44, output: 1.98, cacheRead: 0.044, cacheWrite: 0.55 },
		],
	] as const)("migrates stale Mantle GPT-5.6 metadata for %s", async (modelId, staleCost, longCost) => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-exowatt-gateway-stale-metadata-"));
		const modelsPath = join(tempDir, "models.json");
		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					exowatt: {
						baseUrl: "https://llm.dev.exowatt.com/v1",
						apiKey: "gateway-key",
						api: "openai-completions",
						models: [
							{
								id: modelId,
								name: `Legacy ${modelId}`,
								reasoning: true,
								input: ["text"],
								contextWindow: 1_050_000,
								maxTokens: 77_777,
								cost: staleCost,
							},
						],
					},
				},
			}),
		);
		try {
			const runtime = await ModelRuntime.create({
				credentials: AuthStorage.inMemory(),
				modelsStore: new InMemoryModelsStore(),
				modelsPath,
				allowModelNetwork: false,
			});
			const migrated = runtime.getModel("exowatt", modelId);
			expect(migrated).toMatchObject({
				api: "openai-responses",
				input: ["text", "image"],
				contextWindow: 1_000_000,
				maxTokens: 77_777,
				cost: {
					input: modelId === "sol" ? 5.5 : modelId === "terra" ? 2.2 : 0.22,
					output: modelId === "sol" ? 33 : modelId === "terra" ? 13.2 : 1.32,
					cacheRead: modelId === "sol" ? 0.55 : modelId === "terra" ? 0.22 : 0.022,
					cacheWrite: modelId === "sol" ? 6.875 : modelId === "terra" ? 2.75 : 0.275,
					tiers: [{ inputTokensAbove: 272_000, ...longCost }],
				},
			});
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("leaves an already-correct Responses config unchanged", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-exowatt-gateway-correct-"));
		const modelsPath = writeGatewayModels(tempDir, { api: "openai-responses", modelId: "luna" });
		try {
			const runtime = await ModelRuntime.create({
				credentials: AuthStorage.inMemory(),
				modelsStore: new InMemoryModelsStore(),
				modelsPath,
				allowModelNetwork: false,
			});
			const model = runtime.getModel("exowatt", "luna");
			expect(model?.api).toBe("openai-responses");
			expect(model?.compat).toBeUndefined();
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it.each([
		["provider", "other", "https://llm.dev.exowatt.com/v1"],
		["origin", "exowatt", "https://llm.example.com/v1"],
	])("does not migrate a noncanonical %s identity", async (_label, provider, baseUrl) => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-exowatt-gateway-safe-"));
		const modelsPath = writeGatewayModels(tempDir, { provider, baseUrl, modelId: "luna" });
		try {
			const runtime = await ModelRuntime.create({
				credentials: AuthStorage.inMemory(),
				modelsStore: new InMemoryModelsStore(),
				modelsPath,
				allowModelNetwork: false,
			});
			expect(runtime.getModel(provider, "luna")?.api).toBe("openai-completions");
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("preserves unrelated aliases on the canonical gateway", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-exowatt-gateway-unrelated-"));
		const modelsPath = writeGatewayModels(tempDir, { modelId: "deepseek" });
		try {
			const runtime = await ModelRuntime.create({
				credentials: AuthStorage.inMemory(),
				modelsStore: new InMemoryModelsStore(),
				modelsPath,
				allowModelNetwork: false,
			});
			expect(runtime.getModel("exowatt", "deepseek")?.api).toBe("openai-completions");
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("composes the migration across hub and user model layers", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-exowatt-gateway-layers-"));
		const hubPath = join(tempDir, "hub-models.json");
		const userPath = join(tempDir, "models.json");
		writeFileSync(
			hubPath,
			JSON.stringify({
				providers: {
					exowatt: {
						baseUrl: "https://llm.dev.exowatt.com/v1",
						api: "openai-completions",
						models: [{ id: "luna", name: "Hub Luna", reasoning: true, input: ["text"] }],
					},
				},
			}),
		);
		writeFileSync(
			userPath,
			JSON.stringify({
				providers: {
					exowatt: {
						apiKey: "gateway-key",
						models: [{ id: "sonnet", name: "User Sonnet", reasoning: true, input: ["text"] }],
					},
				},
			}),
		);
		try {
			const runtime = await ModelRuntime.create({
				credentials: AuthStorage.inMemory(),
				modelsStore: new InMemoryModelsStore(),
				modelsPath: userPath,
				modelLayerPathsResolver: () => [hubPath],
				allowModelNetwork: false,
			});
			expect(runtime.getModel("exowatt", "luna")?.api).toBe("openai-responses");
			expect(runtime.getModel("exowatt", "sonnet")?.api).toBe("anthropic-messages");
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});
	it("registers native pi-ai providers with their auth implementation", async () => {
		const runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsStore: new InMemoryModelsStore(),
			modelsPath: null,
			allowModelNetwork: false,
		});
		const nativeModel = {
			...model("native"),
			provider: "extension-native",
			baseUrl: "https://fallback.test/v1",
		};
		const provider: Provider = {
			id: "extension-native",
			name: "Extension Native",
			auth: {
				apiKey: {
					name: "Native setup",
					login: async (interaction) => ({
						type: "api_key",
						key: await interaction.prompt({ type: "secret", message: "API key" }),
					}),
					check: async ({ credential }) =>
						credential?.key ? { type: "api_key", source: "stored native key" } : undefined,
					resolve: async ({ credential }) =>
						credential?.key
							? {
									auth: { apiKey: credential.key, baseUrl: "https://resolved.test/v1" },
									source: "stored native key",
								}
							: undefined,
				},
			},
			getModels: () => [nativeModel],
			stream: () => {
				throw new Error("unused");
			},
			streamSimple: () => {
				throw new Error("unused");
			},
		};

		runtime.registerNativeProvider(provider);
		const registry = new ModelRegistry(runtime);
		expect(registry.getProvider("extension-native")).toBe(provider);
		expect(registry.getRegisteredNativeProvider("extension-native")).toBe(provider);
		expect(registry.getRegisteredProviderIds()).toContain("extension-native");
		expect(registry.find("extension-native", "native")).toBeDefined();

		await runtime.login("extension-native", "api_key", {
			prompt: async () => "secret",
			notify: () => {},
		});
		expect(await registry.getProviderAuth("extension-native")).toMatchObject({
			auth: { apiKey: "secret", baseUrl: "https://resolved.test/v1" },
		});

		registry.unregisterProvider("extension-native");
		expect(registry.getProvider("extension-native")).toBeUndefined();
	});

	// Regression for #9962: initial model selection reads the snapshot before the async refresh finishes.
	it("marks a native provider with a stored credential as configured when it registers", async () => {
		const runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory({
				"extension-native": {
					type: "oauth",
					access: "access",
					refresh: "refresh",
					expires: Date.now() + 3_600_000,
				},
			}),
			modelsStore: new InMemoryModelsStore(),
			modelsPath: null,
			allowModelNetwork: false,
		});
		const nativeModel = { ...model("native"), provider: "extension-native" };
		const unused = () => {
			throw new Error("unused");
		};
		const provider: Provider = {
			id: "extension-native",
			name: "Extension Native",
			auth: {
				oauth: {
					name: "Native OAuth",
					login: unused,
					refresh: async (credential) => credential,
					toAuth: async (credential) => ({ apiKey: credential.access }),
				},
			},
			getModels: () => [nativeModel],
			stream: unused,
			streamSimple: unused,
		};

		runtime.registerNativeProvider(provider);

		expect(runtime.hasConfiguredAuth("extension-native")).toBe(true);
		expect(runtime.isUsingOAuth("extension-native")).toBe(true);
		expect(runtime.getAvailableSnapshot().map((m) => `${m.provider}/${m.id}`)).toContain("extension-native/native");
		await runtime.refresh({ allowNetwork: false });
		expect(runtime.hasConfiguredAuth("extension-native")).toBe(true);
	});

	it("preserves native deferred methods through provider overlays", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-native-provider-deferred-"));
		const modelsPath = join(tempDir, "models.json");
		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"extension-native-deferred": { baseUrl: "https://overlay.test/v1" },
				},
			}),
		);
		try {
			const runtime = await ModelRuntime.create({
				credentials: AuthStorage.inMemory(),
				modelsStore: new InMemoryModelsStore(),
				modelsPath,
				allowModelNetwork: false,
			});
			const nativeModel = {
				...model("native-deferred"),
				provider: "extension-native-deferred",
				baseUrl: "https://native.test/v1",
			};
			let fetchedBaseUrl: string | undefined;
			let fetchedOptions: DeferredFetchOptions | undefined;
			let cancelledId: string | undefined;
			let cancelledOptions: DeferredCancelOptions | undefined;
			const provider: Provider = {
				id: "extension-native-deferred",
				name: "Extension Native Deferred",
				auth: {
					apiKey: {
						name: "Native key",
						resolve: async () => ({ auth: { apiKey: "key" }, source: "native" }),
					},
				},
				getModels: () => [nativeModel],
				stream: () => {
					throw new Error("unused");
				},
				streamSimple: () => {
					throw new Error("unused");
				},
				fetchDeferred: (requestModel, _handle, options) => {
					fetchedBaseUrl = requestModel.baseUrl;
					fetchedOptions = options;
					const message = {
						role: "assistant" as const,
						content: [],
						api: requestModel.api,
						provider: requestModel.provider,
						model: requestModel.id,
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop" as const,
						timestamp: 0,
					};
					const stream = createAssistantMessageEventStream();
					stream.push({ type: "start", partial: message });
					stream.push({ type: "done", reason: "stop", message });
					stream.end(message);
					return stream;
				},
				cancelDeferred: async (_requestModel, handle, options) => {
					cancelledId = handle.id;
					cancelledOptions = options;
				},
			};

			runtime.registerNativeProvider(provider);
			const composedModel = runtime.getModel(provider.id, nativeModel.id);
			expect(composedModel).toBeDefined();

			await runtime.fetchDeferred(
				composedModel!,
				{
					provider: provider.id,
					modelId: nativeModel.id,
					api: nativeModel.api,
					id: "fetch-id",
				},
				{
					wait: 25,
					headers: { "X-Fetch": "fetch" },
					transformHeaders: (headers) => ({ ...headers, "X-Transformed": "fetch" }),
				},
			);
			await runtime.cancelDeferred(
				composedModel!,
				{
					provider: provider.id,
					modelId: nativeModel.id,
					api: nativeModel.api,
					id: "cancel-id",
				},
				{
					timeoutMs: 100,
					transformHeaders: (headers) => ({ ...headers, "X-Transformed": "cancel" }),
				},
			);

			expect(fetchedBaseUrl).toBe("https://overlay.test/v1");
			expect(fetchedOptions).toMatchObject({
				apiKey: "key",
				wait: 25,
				headers: { "X-Fetch": "fetch", "X-Transformed": "fetch" },
			});
			expect(cancelledId).toBe("cancel-id");
			expect(cancelledOptions).toMatchObject({
				apiKey: "key",
				timeoutMs: 100,
				headers: { "X-Transformed": "cancel" },
			});
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("applies models.json overrides above native providers", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-native-provider-"));
		const modelsPath = join(tempDir, "models.json");
		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"extension-native": {
						modelOverrides: {
							native: { contextWindow: 4242 },
						},
					},
				},
			}),
		);
		try {
			const runtime = await ModelRuntime.create({
				credentials: AuthStorage.inMemory(),
				modelsStore: new InMemoryModelsStore(),
				modelsPath,
				allowModelNetwork: false,
			});
			const nativeModel = {
				...model("native"),
				provider: "extension-native",
				baseUrl: "https://native.test/v1",
			};
			runtime.registerNativeProvider({
				id: "extension-native",
				name: "Extension Native",
				auth: {
					apiKey: {
						name: "Native key",
						resolve: async () => ({ auth: { apiKey: "key" }, source: "native" }),
					},
				},
				getModels: () => [nativeModel],
				stream: () => {
					throw new Error("unused");
				},
				streamSimple: () => {
					throw new Error("unused");
				},
			});

			expect(runtime.getModel("extension-native", "native")?.contextWindow).toBe(4242);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("publishes refreshModels results without forcing ModelsStore persistence", async () => {
		const modelsStore = new InMemoryModelsStore();
		const runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsStore,
			modelsPath: null,
			allowModelNetwork: false,
		});
		runtime.registerProvider("extension-dynamic", {
			baseUrl: "http://localhost:8080/v1",
			apiKey: "local",
			api: "openai-completions",
			refreshModels: async () => [
				{
					...model("live"),
					provider: "extension-dynamic",
					baseUrl: "http://localhost:8080/v1",
				},
			],
		});

		await runtime.refresh({ allowNetwork: false });
		expect(runtime.getModel("extension-dynamic", "live")).toBeDefined();
		expect(await modelsStore.read("extension-dynamic")).toBeUndefined();
	});

	it("applies legacy OAuth modifyModels after async credential initialization", async () => {
		const runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory({
				"extension-oauth": {
					type: "oauth",
					access: "access",
					refresh: "refresh",
					expires: Date.now() + 60_000,
				},
			}),
			modelsStore: new InMemoryModelsStore(),
			modelsPath: null,
			allowModelNetwork: false,
		});
		runtime.registerProvider("extension-oauth", {
			baseUrl: "https://example.test/v1",
			api: "openai-completions",
			models: [model("base")],
			oauth: {
				name: "Extension OAuth",
				login: async () => {
					throw new Error("not used");
				},
				refreshToken: async (credential) => credential,
				getApiKey: (credential) => credential.access,
				modifyModels: (models, credential) =>
					credential.access === "access" ? [...models, model("credential-model")] : models,
			},
		});

		await runtime.refresh({ allowNetwork: false });
		expect(runtime.getModel("extension-oauth", "base")).toBeDefined();
		expect(runtime.getModel("extension-oauth", "credential-model")).toBeDefined();

		await runtime.logout("extension-oauth");
		expect(runtime.getModel("extension-oauth", "credential-model")).toBeUndefined();
	});
});
