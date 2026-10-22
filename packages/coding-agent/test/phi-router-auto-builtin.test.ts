import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import { builtInExtensions } from "../src/extensions/index.ts";
import phiRouterAutoExtension, { getPhiRouterAutoEntry } from "../src/extensions/phi-router-auto.ts";

/**
 * The built-in /auto loads phi-router's vendored copy from bundled-extensions/,
 * registers only /auto while /auto is not on, and stays inert when a hub
 * bundle or package copy loaded earlier owns /auto.
 */

const OWNER_KEY = Symbol.for("phi-router.auto.owner-v1");
const globals = globalThis as Record<symbol, unknown>;

async function load() {
	return loadExtensionFromFactory(
		phiRouterAutoExtension,
		process.cwd(),
		createEventBus(),
		createExtensionRuntime(),
		"<inline:phi-router-auto>",
	);
}

describe("built-in phi-router-auto", () => {
	let dir: string;
	let savedConfig: string | undefined;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "phi-router-auto-"));
		savedConfig = process.env.PHI_ROUTER_AUTO_CONFIG;
		process.env.PHI_ROUTER_AUTO_CONFIG = join(dir, "auto.json");
		delete globals[OWNER_KEY];
	});

	afterEach(() => {
		if (savedConfig === undefined) delete process.env.PHI_ROUTER_AUTO_CONFIG;
		else process.env.PHI_ROUTER_AUTO_CONFIG = savedConfig;
		delete globals[OWNER_KEY];
		rmSync(dir, { recursive: true, force: true });
	});

	it("is registered as a hidden built-in and ships a generated copy with its source sha", () => {
		expect(builtInExtensions).toContainEqual({
			name: "phi-router-auto",
			factory: phiRouterAutoExtension,
			hidden: true,
			afterProjectExtensions: true,
		});
		const entry = getPhiRouterAutoEntry();
		expect(existsSync(entry)).toBe(true);
		expect(readFileSync(entry, "utf8")).toMatch(/do not edit/);
		const source = JSON.parse(readFileSync(join(entry, "..", "SOURCE.json"), "utf8")) as { sourceSha: string };
		expect(source.sourceSha).toMatch(/^[0-9a-f]{40}$/);
	});

	it("registers only /auto and writes nothing while /auto is not set up", async () => {
		const extension = await load();
		expect([...extension.commands.keys()]).toEqual(["auto"]);
		expect(extension.tools.size).toBe(0);
		expect(extension.flags.size).toBe(0);
		expect(existsSync(join(dir, "auto.json"))).toBe(false);
		expect(String(globals[OWNER_KEY])).toContain("bundled-extensions/phi-router-auto/");
	});

	it("stays inert when another copy already owns /auto", async () => {
		globals[OWNER_KEY] = "file:///hub/bundles/exowatt/phi-router/v1/extensions/router-auto.ts";
		const extension = await load();
		expect(extension.commands.size).toBe(0);
		expect(extension.tools.size).toBe(0);
		expect(extension.handlers.size).toBe(0);
	});
});
