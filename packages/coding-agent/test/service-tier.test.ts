import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { getSupportedServiceTiers } from "../src/core/service-tier.ts";

function model(api: Api, provider: string, id: string): Model<Api> {
	return {
		api,
		provider,
		id,
		name: id,
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
	};
}

describe("service tier discovery", () => {
	it.each(["gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-6.1-sol", "gpt-5.6", "gpt-5.5"])(
		"advertises Fast for documented Codex model %s",
		(id) => {
			expect(getSupportedServiceTiers(model("openai-codex-responses", "openai-codex", id))).toEqual([
				"default",
				"fast",
			]);
		},
	);
	it.each(["gpt-5.1-codex", "gpt-6.1-astra", "gpt-6.1-luna", "unknown", "gpt-6-astra-ultrafast"])(
		"does not advertise Fast for undocumented Codex model %s",
		(id) => {
			expect(getSupportedServiceTiers(model("openai-codex-responses", "openai-codex", id))).toEqual(["default"]);
		},
	);
	it.each(["claude-opus-5-5", "claude-opus-5", "claude-opus-4-8"])(
		"advertises Fast for first-party Anthropic model %s",
		(id) => {
			expect(getSupportedServiceTiers(model("anthropic-messages", "anthropic", id))).toEqual(["default", "fast"]);
		},
	);
	it.each(["claude-fable-5-1", "claude-sonnet-5-5", "claude-haiku-4-5", "claude-opus-4-7"])(
		"does not advertise Fast for unsupported Anthropic model %s",
		(id) => {
			expect(getSupportedServiceTiers(model("anthropic-messages", "anthropic", id))).toEqual(["default"]);
		},
	);
	it("does not infer premium tiers from a compatible API on another provider", () => {
		expect(getSupportedServiceTiers(model("anthropic-messages", "exowatt", "claude-opus-5-5"))).toEqual(["default"]);
		expect(getSupportedServiceTiers(model("openai-completions", "github-copilot", "gpt-6-sol"))).toEqual(["default"]);
		expect(getSupportedServiceTiers(model("openai-responses", "exowatt", "sol"))).toEqual(["default"]);
		expect(getSupportedServiceTiers(undefined)).toEqual(["default"]);
	});
	it("honors explicit Anthropic gateway compatibility", () => {
		const proxy = model("anthropic-messages", "exowatt", "claude-opus-5-5");
		proxy.compat = { supportsFastMode: true };
		expect(getSupportedServiceTiers(proxy)).toEqual(["default", "fast"]);
	});
	it("accepts dated versions of supported models without admitting adjacent classes", () => {
		expect(
			getSupportedServiceTiers(model("openai-codex-responses", "openai-codex", "gpt-6.1-sol-2026-09-30")),
		).toEqual(["default", "fast"]);
		expect(getSupportedServiceTiers(model("anthropic-messages", "anthropic", "claude-opus-5-5-20260930"))).toEqual([
			"default",
			"fast",
		]);
		expect(
			getSupportedServiceTiers(model("openai-codex-responses", "openai-codex", "gpt-6.1-astra-2026-09-30")),
		).toEqual(["default"]);
	});
});
