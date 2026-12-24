import { afterEach, describe, expect, it } from "vitest";
import { type RelayLinkEvents, RelayLinkManager, type RelayLinkTiming } from "../src/remote/relay/links.ts";
import { FakeRelay, waitUntil } from "./remote-relay-helpers.ts";

const B64 = "A".repeat(43);
let relay: FakeRelay | undefined;
let manager: RelayLinkManager | undefined;

afterEach(async () => {
	manager?.stop();
	manager = undefined;
	await relay?.stop();
	relay = undefined;
});

async function setup(
	nodes: string[],
	timing: Partial<RelayLinkTiming> = {},
	events: RelayLinkEvents = {},
	now: () => number = Date.now,
): Promise<{ relay: FakeRelay; manager: RelayLinkManager; log: string[] }> {
	relay = new FakeRelay(nodes);
	await relay.start();
	const log: string[] = [];
	const url = relay.url;
	manager = new RelayLinkManager({
		hello: () => ({
			hubId: "hub-test",
			hubSecret: B64,
			phoneKeySha256: B64,
			name: "test-host",
			person: "tester",
			hubVersion: "9.9.9",
		}),
		urls: () => [url],
		events,
		log: (line) => log.push(line),
		random: () => 0.5, // no jitter
		now,
		timing: {
			backoffMinMs: 40,
			backoffMaxMs: 160,
			dupRetryMs: 20,
			checkMs: 50,
			welcomeTimeoutMs: 1000,
			connectTimeoutMs: 1000,
			...timing,
		},
	});
	return { relay, manager, log };
}

describe("relay links", () => {
	it("sends hub.hello, gets welcomed and covers every live node with one link each", async () => {
		const { relay, manager } = await setup(["n1", "n2"]);
		manager.start();
		await waitUntil(() => manager.status().links.filter((l) => l.state === "welcomed").length === 2);
		const hello = relay.links[0].hello as Record<string, unknown>;
		expect(hello).toMatchObject({
			t: "hub.hello",
			v: 1,
			hubId: "hub-test",
			hubSecret: B64,
			phoneKeySha256: B64,
			name: "test-host",
			person: "tester",
			hubVersion: "9.9.9",
		});
		const status = manager.status();
		expect(status.nodes.sort()).toEqual(["n1", "n2"]);
		expect(status.missing).toEqual([]);
		expect(status.links.map((l) => l.node).sort()).toEqual(["n1", "n2"]);
		// Covered: no further attempts.
		const attempts = status.attempts;
		await new Promise((r) => setTimeout(r, 200));
		expect(manager.status().attempts).toBe(attempts);
		expect(relay.liveLinks()).toHaveLength(2);
	});

	it("retries a 4000 dup quickly until it lands on the missing node", async () => {
		const { relay, manager } = await setup(["n1", "n2"], { backoffMinMs: 5000, backoffMaxMs: 5000 });
		// The balancer keeps sending the hub to n1 three more times before n2.
		const plan = ["n1", "n1", "n1", "n1", "n2"];
		relay.pick = () => plan.shift() ?? "n2";
		manager.start();
		const started = Date.now();
		await waitUntil(() => manager.status().links.filter((l) => l.state === "welcomed").length === 2, 10000);
		// Three dups, each retried after ~20 ms, never the 5 s failure backoff.
		expect(Date.now() - started).toBeLessThan(2000);
		const dups = relay.links.filter((l) => l.closed?.code === 4000);
		expect(dups).toHaveLength(3);
		expect(
			manager
				.status()
				.links.map((l) => l.node)
				.sort(),
		).toEqual(["n1", "n2"]);
	});

	it("opens a replacement at once on bye", async () => {
		const { relay, manager } = await setup(["n1", "n2"], { backoffMinMs: 5000, backoffMaxMs: 5000 });
		relay.pick = () => "n1";
		relay.nodes.splice(1); // only n1 alive at first
		manager.start();
		await waitUntil(() => manager.status().links.some((l) => l.state === "welcomed"));
		relay.nodes.push("n2");
		relay.pick = undefined;
		const before = relay.links.length;
		relay.bye("n1", 1000);
		// The replacement arrives long before n1 closes and long before any backoff.
		await waitUntil(() => relay.links.length > before && relay.liveLinks().some((l) => l.node === "n2"), 3000);
		expect(relay.links.at(-1)?.node).toBe("n2");
		await waitUntil(() => manager.status().links.every((l) => l.node === "n2"), 10000);
	});

	it("backs off 0.5 s → 10 s style (scaled) on failures and resets on welcome", async () => {
		const { relay, manager } = await setup(["n1"]);
		relay.rejectHubs = true;
		const attempts: number[] = [];
		const origPick = () => "n1";
		relay.pick = origPick;
		// Count upgrade attempts from the manager's own counter.
		manager.start();
		const t0 = Date.now();
		await waitUntil(() => manager.status().attempts >= 5, 10000);
		attempts.push(Date.now() - t0);
		// 40 + 80 + 160 + 160 ms of backoff before the 5th attempt (no jitter).
		expect(attempts[0]).toBeGreaterThanOrEqual(400);
		expect(manager.status().lastError?.message).toMatch(/failed/);
		relay.rejectHubs = false;
		await waitUntil(() => manager.status().links.some((l) => l.state === "welcomed"), 10000);
		expect(manager.status().lastError).toBeUndefined();
	});

	it("sends hb and drops a link that goes silent, then relinks", async () => {
		// The manager's clock only moves while the test polls below: on the wall clock, a stalled event loop looks
		// like a silent relay and the first link is dropped before the relay goes silent.
		let clock = 1_000_000;
		const advance = () => {
			clock += 10;
		};
		const { relay, manager, log } = await setup(["n1"], { hbMs: 30, idleMs: 120 }, {}, () => clock);
		manager.start();
		await waitUntil(() => relay.liveLinks().length === 1);
		await waitUntil(() => relay.links[0].frames.filter((f) => f.t === "hb").length >= 2);
		const first = relay.links[0];
		await waitUntil(() => manager.status().links[0].lastHbAt !== undefined);
		relay.silent = true;
		await waitUntil(() => {
			advance();
			return first.closed !== undefined;
		});
		expect(log.some((line) => /silent/.test(line))).toBe(true);
		relay.silent = false;
		await waitUntil(() => {
			advance();
			return relay.liveLinks().length === 1 && relay.liveLinks()[0] !== first;
		});
	});

	it("routes open / data / close events per stream and never throws on handler errors", async () => {
		const seen: string[] = [];
		const { relay, manager } = await setup(
			["n1"],
			{},
			{
				open: () => {
					seen.push("open");
					throw new Error("handler bug");
				},
			},
		);
		manager.start();
		await waitUntil(() => relay.liveLinks().length === 1);
		relay.liveLinks()[0].ws.send(JSON.stringify({ t: "open", s: 7 }));
		await waitUntil(() => seen.length === 1);
		// Still linked after the handler threw.
		expect(manager.status().links[0].state).toBe("welcomed");
	});

	it("stop closes every link and stops reconnecting", async () => {
		const { relay, manager } = await setup(["n1", "n2"]);
		manager.start();
		await waitUntil(() => relay.liveLinks().length === 2);
		manager.stop();
		await waitUntil(() => relay.liveLinks().length === 0);
		const count = relay.links.length;
		await new Promise((r) => setTimeout(r, 150));
		expect(relay.links.length).toBe(count);
	});
});
