import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryModelsStore, type Model, type Provider } from "@earendil-works/pi-ai";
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
				expect(migrated?.compat).toMatchObject({
					supportsExplicitPromptCacheMode: true,
					supportsExplicitPromptCacheBreakpoints: true,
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

	it("refreshes only known stale GPT-5.6 gateway metadata", async () => {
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
								id: "sol",
								name: "Legacy Sol",
								reasoning: true,
								input: ["text"],
								contextWindow: 1_050_000,
								cost: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0 },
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
			const migrated = runtime.getModel("exowatt", "sol");
			expect(migrated).toMatchObject({
				api: "openai-responses",
				input: ["text", "image"],
				contextWindow: 272_000,
				cost: { input: 5.5, output: 33, cacheRead: 0.55, cacheWrite: 6.875 },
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
		const modelsPath = writeGatewayModels(tempDir, { modelId: "sonnet" });
		try {
			const runtime = await ModelRuntime.create({
				credentials: AuthStorage.inMemory(),
				modelsStore: new InMemoryModelsStore(),
				modelsPath,
				allowModelNetwork: false,
			});
			expect(runtime.getModel("exowatt", "sonnet")?.api).toBe("openai-completions");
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
			expect(runtime.getModel("exowatt", "sonnet")?.api).toBe("openai-completions");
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
