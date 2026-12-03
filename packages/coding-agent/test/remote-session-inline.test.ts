/**
 * phi remote, session side: live inline displays. A real AgentSession with the `remote` extension and a stand-in
 * `inline_display` tool that streams its screen on the inline-display event bus channels, against a fake hub that
 * does (or does not) announce the `inline` feature.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import {
	INLINE_INPUT_CHANNEL,
	INLINE_LIVE_CHANNEL,
	INLINE_REMOTE_CHANNEL,
	type InlineInputEvent,
} from "../src/extensions/inline-display/live-channel.ts";
import remoteExtension, { resetRemoteState } from "../src/extensions/remote/index.ts";
import { inlineFrameOf } from "../src/extensions/remote/transcript.ts";
import type { TranscriptItem } from "../src/remote/protocol.ts";
import { createHarnessWithExtensions, type Harness } from "./test-harness.ts";

type Frame = any;
const ESC = "\x1b";

class FakeHub {
	readonly frames: Frame[] = [];
	private socket: Socket | undefined;
	private server!: Server;
	private nextId = 0;
	readonly path: string;
	private readonly features: string[] | undefined;

	constructor(dir: string, features?: string[]) {
		this.path = join(dir, "hub.sock");
		this.features = features;
	}

	async listen(): Promise<void> {
		this.server = createServer((socket) => {
			this.socket = socket;
			let buffer = "";
			socket.setEncoding("utf8");
			socket.on("data", (chunk: string) => {
				buffer += chunk;
				let newline = buffer.indexOf("\n");
				while (newline !== -1) {
					const frame = JSON.parse(buffer.slice(0, newline));
					buffer = buffer.slice(newline + 1);
					newline = buffer.indexOf("\n");
					this.frames.push(frame);
					if (frame.t === "register") {
						const registered = {
							t: "registered",
							hubId: "hub-test",
							...(this.features ? { features: this.features } : {}),
						};
						socket.write(`${JSON.stringify(registered)}\n`);
					}
				}
			});
			socket.on("error", () => undefined);
		});
		await new Promise<void>((resolve) => this.server.listen(this.path, resolve));
	}

	async request(op: string, args: Record<string, unknown> = {}): Promise<Frame> {
		const id = `r${++this.nextId}`;
		this.socket?.write(`${JSON.stringify({ t: "req", id, op, args })}\n`);
		return waitFor(() => this.frames.find((frame) => frame.t === "reply" && frame.re === id));
	}

	inline(): Frame[] {
		return this.frames
			.filter((f) => f.t === "event" && String(f.event.type).startsWith("inline."))
			.map((f) => f.event);
	}

	async close(): Promise<void> {
		this.socket?.destroy();
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
	}
}

async function waitFor<T>(probe: () => T | undefined | false, timeoutMs = 5000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = probe();
		if (value) return value;
		if (Date.now() > deadline) throw new Error("timed out");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** A stand-in for the inline-display extension: draws two screens, quits on "q", returns a static frame. */
function displayStandIn() {
	let api: ExtensionAPI | undefined;
	const watching: boolean[] = [];
	const inputs: InlineInputEvent[] = [];
	const factory = (pi: ExtensionAPI) => {
		api = pi;
		pi.events.on(INLINE_REMOTE_CHANNEL, (data) => watching.push((data as { watching: boolean }).watching));
		pi.events.on(INLINE_INPUT_CHANNEL, (data) => inputs.push(data as InlineInputEvent));
	};
	const tool: AgentTool = {
		name: "inline_display",
		label: "Inline display",
		description: "Show a frame",
		parameters: Type.Object({ source: Type.String() }),
		execute: async (toolCallId) => {
			const frame = (lines: string[]) =>
				api?.events.emit(INLINE_LIVE_CHANNEL, {
					type: "frame",
					toolCallId,
					cols: 12,
					rows: 2,
					lines,
					title: "Demo",
					interactive: true,
					sizing: "phone",
					cursor: [0, 2],
				});
			frame(["hi", ""]);
			await waitFor(() => inputs.some((input) => input.data === "j"));
			frame(["hi", `${ESC}[1mmoved${ESC}[0m`]);
			await waitFor(() => inputs.some((input) => input.data === "q"));
			api?.events.emit(INLINE_LIVE_CHANNEL, { type: "end", toolCallId });
			return {
				content: [{ type: "text", text: "Shown inline to the user (1 rows × 2 cols)." }],
				details: {
					ansi: `${ESC}[32mhi${ESC}[0m`,
					rows: 1,
					cols: 2,
					mode: "contract",
					interactive: true,
					frames: ["a", "b"],
					frameMs: 120,
				},
			};
		},
	};
	return { factory, tool, watching, inputs };
}

describe("phi remote inline displays (session side)", () => {
	let dir: string;
	let hub: FakeHub;
	let harness: Harness | undefined;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "phri-"));
		vi.stubEnv("PI_REMOTE_DIR", dir);
		vi.stubEnv("PI_SUBAGENT_ID", undefined);
		vi.stubEnv("PHI_REMOTE", undefined);
		vi.stubEnv("PHI_REMOTE_SPAWN_ID", undefined);
	});

	afterEach(async () => {
		if (harness) {
			await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			harness.cleanup();
			harness = undefined;
		}
		resetRemoteState();
		await hub.close().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	});

	async function start(features: string[] | undefined) {
		hub = new FakeHub(dir, features);
		await hub.listen();
		const display = displayStandIn();
		harness = await createHarnessWithExtensions({
			responses: [{ toolCalls: [{ id: "call_show", name: "inline_display", args: { source: "app" } }] }, "Done."],
			tools: [display.tool],
			baseToolsOverride: { inline_display: display.tool },
			extensionFactories: [
				{ name: "remote", factory: remoteExtension },
				{ name: "display", factory: display.factory },
			],
		});
		await harness.session.bindExtensions({ mode: "rpc" });
		await waitFor(() => hub.frames.find((frame) => frame.t === "register"));
		return display;
	}

	it("streams the screen, takes keys, ends, and keeps the static frame on the tool item", async () => {
		const display = await start(["inline"]);
		await waitFor(() => display.watching.at(-1) === true);

		const prompt = await hub.request("prompt", { text: "show it", mode: "auto" });
		expect(prompt.ok).toBe(true);
		const first = await waitFor(() => hub.inline().find((event) => event.type === "inline.frame"));
		expect(first).toEqual({
			type: "inline.frame",
			toolCallId: "call_show",
			seq: expect.any(Number),
			cols: 12,
			rows: 2,
			lines: [
				[0, "hi"],
				[1, ""],
			],
			full: true,
			title: "Demo",
			interactive: true,
			sizing: "phone",
			cursor: [0, 2],
		});

		expect(await hub.request("inline", { toolCallId: "other", data: "j" })).toMatchObject({
			ok: false,
			error: { code: "not_found" },
		});
		expect(await hub.request("inline", { toolCallId: "call_show", cols: 5, rows: 10 })).toMatchObject({
			ok: false,
			error: { code: "bad_request" },
		});
		expect(await hub.request("inline", { toolCallId: "call_show", data: "x".repeat(300) })).toMatchObject({
			ok: false,
			error: { code: "bad_request" },
		});
		expect(await hub.request("inline", { toolCallId: "call_show", data: "j", cols: 40, rows: 20 })).toMatchObject({
			ok: true,
		});
		expect(display.inputs).toEqual([{ toolCallId: "call_show", data: "j", cols: 40, rows: 20 }]);
		const moved = await waitFor(() =>
			hub.inline().find((event) => event.type === "inline.frame" && event.lines[1][1].includes("moved")),
		);
		expect(moved.seq).toBeGreaterThan(first.seq);

		// A refresh sends the whole screen again.
		const before = hub.inline().length;
		expect(await hub.request("inline", { toolCallId: "call_show", refresh: true })).toMatchObject({ ok: true });
		await waitFor(() => hub.inline().length > before);

		expect(await hub.request("inline", { toolCallId: "call_show", data: "q" })).toMatchObject({ ok: true });
		await waitFor(() => hub.inline().some((event) => event.type === "inline.end"));
		expect(await hub.request("inline", { toolCallId: "call_show", data: "q" })).toMatchObject({
			ok: false,
			error: { code: "not_found" },
		});

		// The tool item carries the static frame (and the animation), live and in the snapshot alike.
		const expected = {
			ansi: `${ESC}[32mhi${ESC}[0m`,
			rows: 1,
			cols: 2,
			interactive: true,
			frames: ["a", "b"],
			frameMs: 120,
		};
		await waitFor(() =>
			hub.frames.some(
				(f) =>
					f.t === "event" && f.event.type === "item.upsert" && f.event.item.kind === "tool" && f.event.item.inline,
			),
		);
		const live = hub.frames
			.filter((f) => f.t === "event" && f.event.type === "item.upsert" && f.event.item.kind === "tool")
			.at(-1).event.item;
		expect(live.inline).toEqual(expected);
		await harness!.session.waitForIdle();
		const snapshot = await hub.request("snapshot", {});
		const tool = (snapshot.data.items as TranscriptItem[]).find((item) => item.kind === "tool");
		expect(tool).toMatchObject({ name: "inline_display", status: "ok", inline: expected });
	});

	it("sends nothing live to a hub without inline", async () => {
		const display = await start(undefined);
		const prompt = await hub.request("prompt", { text: "show it", mode: "auto" });
		expect(prompt.ok).toBe(true);
		// The display still runs (the user could be at the terminal); the phone path stays quiet.
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(await hub.request("inline", { toolCallId: "call_show", data: "j" })).toMatchObject({ ok: true });
		expect(await hub.request("inline", { toolCallId: "call_show", data: "q" })).toMatchObject({ ok: true });
		await harness!.session.waitForIdle();
		expect(hub.inline()).toEqual([]);
		expect(display.watching).not.toContain(true);
	});
});

describe("inlineFrameOf", () => {
	it("reads inline_display details and caps them", () => {
		expect(inlineFrameOf({ ansi: "a\nb", rows: 2, cols: 1, mode: "ansi", title: " T\n" })).toEqual({
			ansi: "a\nb",
			rows: 2,
			cols: 1,
			title: "T",
		});
		expect(inlineFrameOf({ rows: 1 })).toBeUndefined();
		expect(inlineFrameOf(undefined)).toBeUndefined();
		const big = inlineFrameOf({ ansi: Array.from({ length: 2000 }, () => "x".repeat(60)).join("\n"), cols: 60 });
		expect(big?.truncated).toBe(true);
		expect(Buffer.byteLength(big?.ansi ?? "")).toBeLessThanOrEqual(64 * 1024);
		expect(big?.rows).toBe(big?.ansi.split("\n").length);
		const frames = inlineFrameOf({ ansi: "a", cols: 1, frames: ["1", 2, "3"], frameMs: 5 });
		expect(frames).toMatchObject({ frames: ["1", "3"], frameMs: 50 });
		expect(inlineFrameOf({ ansi: "a", cols: 1, frames: ["only"] })).not.toHaveProperty("frames");
	});
});
