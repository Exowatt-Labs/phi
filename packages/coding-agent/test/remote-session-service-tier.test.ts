/**
 * phi remote, session side: `setServiceTier` (fast mode from the phone or an overseer), the summary's
 * `fast`, and the session the hub started in a FORCA tab (a spawn id, a terminal, closable by the hub).
 */

import type { ServiceTier } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "../src/core/extensions/types.ts";
import { SessionBridge } from "../src/extensions/remote/bridge.ts";
import type { LinkLike } from "../src/extensions/remote/link.ts";
import type { SessionToHub } from "../src/remote/protocol.ts";

type Frame = any;

function fakeLink(): LinkLike & { sent: Frame[] } {
	const sent: Frame[] = [];
	return {
		connected: true,
		sent,
		send(frame: SessionToHub) {
			sent.push(JSON.parse(JSON.stringify(frame)));
		},
	};
}

const OPUS = { provider: "anthropic", id: "claude-opus-5-5", name: "Opus", api: "anthropic-messages", reasoning: true };
const SONNET = {
	provider: "anthropic",
	id: "claude-sonnet-5",
	name: "Sonnet",
	api: "anthropic-messages",
	reasoning: true,
};

function makeBridge(
	options: { model?: Record<string, unknown>; spawnId?: string; headless?: boolean; tierApi?: boolean } = {},
) {
	const link = fakeLink();
	let tier: ServiceTier = "default";
	const setServiceTier = vi.fn((next: ServiceTier | undefined) => {
		tier = next ?? "default";
	});
	const pi = {
		sendUserMessage: vi.fn(),
		setModel: vi.fn(async () => true),
		setThinkingLevel: vi.fn(),
		getThinkingLevel: () => "off" as const,
		getSessionName: () => undefined,
		...(options.tierApi === false ? {} : { getServiceTier: () => tier, setServiceTier }),
	};
	const ctx = {
		mode: "tui",
		cwd: "/tmp/project",
		model: options.model ?? OPUS,
		sessionManager: {
			getSessionId: () => "session-1",
			getLeafId: () => null,
			getBranch: () => [],
			getEntries: () => [],
			getEntry: () => undefined,
		},
		isIdle: () => true,
		abort: vi.fn(),
		shutdown: vi.fn(),
		getContextUsage: () => undefined,
		modelRegistry: { getAvailable: () => [], find: () => undefined },
	} as unknown as ExtensionContext;
	const shutdown = vi.fn();
	const bridge = new SessionBridge({
		pi,
		ctx,
		link,
		host: "box",
		spawnId: options.spawnId,
		...(options.headless !== undefined ? { headless: options.headless } : {}),
		shutdown,
		env: {},
	});
	const setTier = (next: ServiceTier) => {
		tier = next;
	};
	return { bridge, link, setServiceTier, shutdown, setTier };
}

async function request(bridge: SessionBridge, link: ReturnType<typeof fakeLink>, op: string, args: unknown = {}) {
	const id = `q${Math.random()}`;
	bridge.onFrame({ t: "req", id, op, args } as never);
	await vi.waitFor(() => {
		if (!link.sent.some((frame) => frame.t === "reply" && frame.re === id)) throw new Error("no reply yet");
	});
	return link.sent.find((frame) => frame.t === "reply" && frame.re === id)!;
}

function lastSummary(link: ReturnType<typeof fakeLink>) {
	return link.sent.filter((frame) => frame.t === "register" || frame.t === "upsert").at(-1)!.session;
}

describe("session bridge: service tier", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("turns fast mode on and off, reporting the tier and fast support, and pushes `fast`", async () => {
		const { bridge, link, setServiceTier } = makeBridge();
		bridge.onConnected();
		expect(lastSummary(link)).not.toHaveProperty("fast");

		expect(await request(bridge, link, "setServiceTier", { tier: "fast" })).toMatchObject({
			ok: true,
			data: { serviceTier: "fast", fastSupported: true },
		});
		expect(setServiceTier).toHaveBeenLastCalledWith("fast");
		await vi.waitFor(() => expect(lastSummary(link).fast).toBe(true));

		// `default` pins the standard tier (over a `serviceTier: fast` setting), as `/fast off` does.
		expect(await request(bridge, link, "setServiceTier", { tier: "default" })).toMatchObject({
			ok: true,
			data: { serviceTier: "default", fastSupported: true },
		});
		expect(setServiceTier).toHaveBeenLastCalledWith("default");
		await vi.waitFor(() => expect(lastSummary(link)).not.toHaveProperty("fast"));
		bridge.dispose();
	});

	it("refuses fast on a model without a fast tier, and bad tiers", async () => {
		const { bridge, link, setServiceTier } = makeBridge({ model: SONNET });
		bridge.onConnected();
		expect(await request(bridge, link, "setServiceTier", { tier: "fast" })).toMatchObject({
			ok: false,
			error: { code: "bad_request", message: "model anthropic/claude-sonnet-5 has no fast mode" },
		});
		expect(await request(bridge, link, "setServiceTier", { tier: "ultrafast" })).toMatchObject({
			ok: false,
			error: { code: "bad_request" },
		});
		expect(setServiceTier).not.toHaveBeenCalled();
		expect(await request(bridge, link, "setServiceTier", { tier: "default" })).toMatchObject({
			ok: true,
			data: { serviceTier: "default", fastSupported: false },
		});
		bridge.dispose();

		const old = makeBridge({ tierApi: false });
		old.bridge.onConnected();
		expect(await request(old.bridge, old.link, "setServiceTier", { tier: "fast" })).toMatchObject({
			ok: false,
			error: { code: "bad_request" },
		});
		old.bridge.dispose();
	});

	it("reports `fast` for a session that already runs fast (setting, --service-tier, ultrafast)", () => {
		const { bridge, link, setTier } = makeBridge();
		setTier("ultrafast");
		bridge.onConnected();
		expect(lastSummary(link).fast).toBe(true);
		bridge.dispose();
	});
});

describe("session bridge: started by the hub in a FORCA tab", () => {
	it("registers as interactive with its spawn id and closes only for the hub", async () => {
		const tab = makeBridge({ spawnId: "spawn-9", headless: false });
		tab.bridge.onConnected();
		expect(tab.link.sent[0]).toMatchObject({ t: "register", spawnId: "spawn-9", session: { kind: "interactive" } });
		expect(await request(tab.bridge, tab.link, "close", {})).toMatchObject({
			ok: false,
			error: { code: "forbidden" },
		});
		expect(await request(tab.bridge, tab.link, "close", { hub: true })).toMatchObject({ ok: true });
		await vi.waitFor(() => expect(tab.shutdown).toHaveBeenCalledOnce());
		tab.bridge.dispose();

		// An interactive session the hub did not start refuses the hub's close.
		const plain = makeBridge();
		plain.bridge.onConnected();
		expect(plain.link.sent[0]).not.toHaveProperty("spawnId");
		expect(await request(plain.bridge, plain.link, "close", { hub: true })).toMatchObject({
			ok: false,
			error: { code: "forbidden", message: "only headless sessions can be closed remotely" },
		});
		expect(plain.shutdown).not.toHaveBeenCalled();
		plain.bridge.dispose();

		// A spawn id alone still means headless (the hub's `--mode rpc` children).
		const headless = makeBridge({ spawnId: "spawn-1" });
		headless.bridge.onConnected();
		expect(headless.link.sent[0]).toMatchObject({ session: { kind: "headless" } });
		headless.bridge.dispose();
	});
});
