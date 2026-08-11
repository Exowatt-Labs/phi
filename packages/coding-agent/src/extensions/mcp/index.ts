import { getAgentDir } from "../../config.ts";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { type CachedCatalog, CatalogCache } from "./cache.ts";
import { connectServer, type McpClient } from "./client.ts";
import { type BridgeConfig, loadBridgeConfig, resolveConfigPath, type ServerEntry } from "./config.ts";
import { FINDER_TOOL_NAME, registerToolFinder } from "./finder.ts";
import { errorMessage } from "./json.ts";
import { McpError, type McpServerIdentity, type McpToolInfo } from "./protocol.ts";
import type { FinderCatalogEntry, McpFinderRuntime, McpServerRuntime, ServerConnectionStatus } from "./runtime.ts";
import { type RegisteredTool, registerServerTools, ToolNameRegistry } from "./tools.ts";

type Reporter = (ctx: ExtensionContext, message: string, level: "info" | "warning" | "error") => void;

const MCP_STATUS_KEY = "mcp";

class ServerState implements McpServerRuntime {
	readonly serverName: string;
	readonly entry: ServerEntry;
	private readonly owner: McpManager;
	status: ServerConnectionStatus = "idle";
	catalog: McpToolInfo[] = [];
	identity: McpServerIdentity | undefined;
	error: string | undefined;
	client: McpClient | undefined;
	connectPromise: Promise<McpClient> | undefined;
	controller: AbortController | undefined;
	operation = 0;

	constructor(entry: ServerEntry, owner: McpManager) {
		this.entry = entry;
		this.owner = owner;
		this.serverName = entry.name;
	}

	ensureConnection(signal?: AbortSignal): Promise<McpClient> {
		return this.owner.ensureState(this, signal);
	}

	refreshCatalog(): Promise<void> {
		return this.owner.refreshState(this);
	}
}

class McpManager implements McpFinderRuntime {
	private readonly states = new Map<string, ServerState>();
	private readonly registered = new Map<ServerState, RegisteredTool[]>();
	private readonly refreshes = new Map<ServerState, Promise<void>>();
	private readonly owned = new Set<string>();
	private readonly names = new ToolNameRegistry();
	private cache: CatalogCache | undefined;
	private epoch = 0;
	private closing = false;
	private finderRegistered = false;
	private reportContext: ExtensionContext | undefined;
	private report: Reporter = () => undefined;
	private announcedReadyEpoch = -1;
	private readonly pi: ExtensionAPI;

	constructor(pi: ExtensionAPI) {
		this.pi = pi;
	}

	get currentEpoch(): number {
		return this.epoch;
	}

	getServers(): readonly McpServerRuntime[] {
		return [...this.states.values()];
	}

	getCatalogEntries(): readonly FinderCatalogEntry[] {
		const entries: FinderCatalogEntry[] = [];
		for (const state of this.states.values()) {
			for (const tool of this.registered.get(state) ?? []) entries.push(tool);
		}
		return entries;
	}

	describeInventory(): string {
		const parts = [...this.states.values()].map((state) => {
			const count = state.catalog.length;
			return count > 0 ? `${state.serverName} (${count} tools)` : `${state.serverName} (${state.status})`;
		});
		return parts.length > 0 ? parts.join(", ") : "nothing";
	}

	async beginSession(config: BridgeConfig, ctx: ExtensionContext): Promise<void> {
		await this.stop();
		this.epoch++;
		this.closing = false;
		this.reportContext = ctx;
		this.report = report;
		this.announcedReadyEpoch = -1;
		this.cache = undefined;
		this.states.clear();
		this.registered.clear();

		for (const entry of config.servers) this.states.set(entry.name, new ServerState(entry, this));
		this.names.setServerNames([...this.states.keys()]);
		if (this.states.size === 0) return;

		// Register before touching the network or waiting on the cache. The finder
		// exists while every background handshake is still in flight.
		if (!this.finderRegistered) {
			registerToolFinder(this.pi, this);
			this.finderRegistered = true;
		}
		this.owned.add(FINDER_TOOL_NAME);
		this.reconcile();

		const cache = await CatalogCache.open(getAgentDir());
		if (!this.isLive(this.epoch)) return;
		this.cache = cache;
		for (const state of this.states.values()) {
			const cached = cache.get(state.serverName, state.entry.fingerprint);
			if (!cached) continue;
			state.catalog = cached.tools;
			state.identity = cached.identity;
			state.status = "cached";
		}
		this.reconcile();

		for (const state of this.states.values()) {
			// Every connection starts in parallel. The explicit rejection handler is
			// important: background failures must not become unhandled rejections.
			void state.ensureConnection().catch((error: unknown) => {
				if (this.isLive(this.epoch)) this.noteFailure(state, error);
			});
		}
	}

	async stop(): Promise<void> {
		this.reportContext?.ui.setStatus(MCP_STATUS_KEY, undefined);
		this.closing = true;
		this.epoch++;
		const states = [...this.states.values()];
		this.states.clear();
		this.registered.clear();
		const waits = states.map(async (state) => {
			state.status = "closed";
			state.operation++;
			state.controller?.abort();
			await state.connectPromise?.catch(() => undefined);
			await state.client?.close().catch(() => undefined);
			state.client = undefined;
			state.connectPromise = undefined;
		});
		await Promise.all(waits);
		const cache = this.cache;
		if (cache) await cache.flush().catch(() => undefined);
		this.cache = undefined;
		this.reportContext = undefined;
		this.report = () => undefined;
		this.reconcile();
	}

	async ensureServer(serverName: string): Promise<McpServerRuntime> {
		const state = [...this.states.values()].find(
			(entry) => entry.serverName.toLowerCase() === serverName.toLowerCase(),
		);
		if (!state) throw new Error(`No bridged server named "${serverName}".`);
		await state.ensureConnection();
		return state;
	}

	ensureState(state: ServerState, signal?: AbortSignal): Promise<McpClient> {
		if (!this.isCurrentState(state))
			return Promise.reject(new McpError(`MCP server ${state.serverName} is not active.`));
		if (state.client) return awaitSignal(Promise.resolve(state.client), signal);
		const promise = state.connectPromise ?? this.startConnection(state);
		return awaitSignal(promise, signal);
	}

	refreshState(state: ServerState): Promise<void> {
		if (!this.isCurrentState(state)) return Promise.resolve();
		const existing = this.refreshes.get(state);
		if (existing) return existing;
		const refresh = this.doRefresh(state);
		this.refreshes.set(state, refresh);
		void refresh.then(
			() => this.clearRefresh(state, refresh),
			() => this.clearRefresh(state, refresh),
		);
		return refresh;
	}

	private async doRefresh(state: ServerState): Promise<void> {
		if (!this.isCurrentState(state)) return;
		const pending = state.connectPromise;
		if (pending) await pending.catch(() => undefined);
		if (!this.isCurrentState(state)) return;
		const oldClient = state.client;
		state.client = undefined;
		state.catalog = [];
		state.status = "idle";
		state.error = undefined;
		state.operation++;
		this.reconcile();
		const cache = this.cache;
		if (cache) await cache.remove(state.serverName).catch(() => undefined);
		if (oldClient) await oldClient.close().catch(() => undefined);
		await this.startConnection(state).catch(() => undefined);
	}

	private clearRefresh(state: ServerState, refresh: Promise<void>): void {
		if (this.refreshes.get(state) === refresh) this.refreshes.delete(state);
	}

	async awaitInstructions(): Promise<void> {
		const waits = [...this.states.values()]
			// A cached identity with no instructions is still authoritative: the
			// server returned no instructions when that catalog was recorded. Only
			// wait when no cached/live identity exists at all.
			.filter((state) => state.entry.injectInstructions && !state.identity)
			.map((state) => state.ensureConnection().catch(() => undefined));
		await Promise.all(waits);
	}

	buildInstructionsBlock(): string | undefined {
		const sections: string[] = [];
		for (const state of this.states.values()) {
			if (!state.entry.injectInstructions) continue;
			const instructions = state.identity?.instructions?.trim();
			if (!instructions) continue;
			const heading =
				state.entry.toolMode === "lazy"
					? `### ${state.serverName}\n\n_Its tools are not in your tool list yet — call \`${FINDER_TOOL_NAME}\` to load the ones you need, then call them._`
					: `### ${state.serverName}`;
			sections.push(`${heading}\n\n${instructions}`);
		}
		if (sections.length === 0) return undefined;
		return [
			"## MCP server instructions",
			"",
			"These servers are bridged into this session; their tools are named `mcp_<server>_<tool>`.",
			"",
			sections.join("\n\n"),
		].join("\n");
	}

	formatStatus(configPath: string, defaults: BridgeConfig["defaults"] | undefined): string {
		const lines = [`config: ${configPath}`];
		if (defaults)
			lines.push(`defaults: toolMode ${defaults.toolMode}, injectInstructions ${defaults.injectInstructions}`);
		if (this.states.size === 0) {
			lines.push("no MCP servers configured");
			return lines.join("\n");
		}
		const active = new Set(this.pi.getActiveTools());
		for (const state of this.states.values()) {
			const tools = this.registered.get(state) ?? [];
			const loaded =
				state.entry.toolMode === "lazy"
					? `${tools.filter((tool) => active.has(tool.name)).length}/${tools.length} loaded`
					: "all loaded";
			const identity = state.identity;
			lines.push(
				`${state.status === "ready" || state.status === "cached" ? "✓" : "✗"} ${state.serverName} — ${state.status} — ${tools.length} tools — ${state.entry.toolMode}, ${loaded}${
					identity
						? ` — ${identity.serverName ?? "unknown"} ${identity.serverVersion ?? ""} (MCP ${identity.protocolVersion})`
						: ""
				}`,
			);
			if (!state.entry.injectInstructions && identity?.instructions)
				lines.push("    instructions withheld (injectInstructions: false)");
			if (state.error) lines.push(`    error: ${state.error}`);
			const listed = state.entry.toolMode === "lazy" ? tools.filter((tool) => active.has(tool.name)) : tools;
			lines.push(listed.length > 0 ? `    ${listed.map((tool) => tool.name).join(", ")}` : "    (none loaded yet)");
		}
		return lines.join("\n");
	}

	private startConnection(state: ServerState): Promise<McpClient> {
		if (!this.isCurrentState(state))
			return Promise.reject(new McpError(`MCP server ${state.serverName} is not active.`));
		if (state.client) return Promise.resolve(state.client);
		if (state.connectPromise) return state.connectPromise;

		const epoch = this.epoch;
		const operation = ++state.operation;
		const controller = new AbortController();
		state.controller = controller;
		state.status = "connecting";
		state.error = undefined;
		const promise = connectServer(state.serverName, state.entry.config, controller.signal, {
			// An OAuth login has to be visible: the user is being sent to a browser.
			notice: (message, level) => this.report(this.reportContext as ExtensionContext, message, level),
		})
			.then(async (client) => {
				if (!this.isCurrent(state, epoch, operation)) {
					await client.close().catch(() => undefined);
					throw new McpError(`MCP server ${state.serverName} connection was superseded.`);
				}
				state.client = client;
				state.identity = client.identity;
				state.catalog = client.tools;
				state.status = "ready";
				state.error = undefined;
				this.reconcile();
				const cache = this.cache;
				if (cache) {
					const record: CachedCatalog = {
						serverName: state.serverName,
						fingerprint: state.entry.fingerprint,
						timestamp: Date.now(),
						identity: client.identity,
						tools: client.tools,
					};
					void cache.put(record).catch(() => undefined);
				}
				return client;
			})
			.catch((error: unknown) => {
				if (this.isCurrent(state, epoch, operation)) {
					state.status = "failed";
					state.error = errorMessage(error);
					this.reconcile();
				}
				throw error;
			});
		state.connectPromise = promise;
		// Attach a terminal observer without changing the promise callers await.
		void promise.then(
			() => this.clearConnectionPromise(state, promise),
			() => this.clearConnectionPromise(state, promise),
		);
		return promise;
	}

	private clearConnectionPromise(state: ServerState, promise: Promise<McpClient>): void {
		if (state.connectPromise === promise) {
			state.connectPromise = undefined;
			state.controller = undefined;
		}
	}

	private noteFailure(state: ServerState, error: unknown): void {
		state.error = errorMessage(error);
		this.report(
			this.reportContext as ExtensionContext,
			`mcp: ${state.serverName} unavailable — ${state.error}`,
			"warning",
		);
	}

	private reconcile(): void {
		try {
			if (this.finderRegistered && this.states.size > 0) registerToolFinder(this.pi, this);
			const usedNames = new Set(
				this.pi
					.getAllTools()
					.map((tool) => tool.name)
					.filter((name) => !this.owned.has(name)),
			);
			usedNames.add(FINDER_TOOL_NAME);
			for (const state of this.states.values()) {
				const tools = registerServerTools(this.pi, state, state.catalog, usedNames, this.names);
				this.registered.set(state, tools);
				for (const tool of tools) this.owned.add(tool.name);
			}
			this.applyToolModes();
			this.updateConnectionStatus();
		} catch (error) {
			// A stale extension runtime can reject registrations during teardown. It
			// must not turn a late background handshake into an unhandled rejection.
			if (!this.closing) console.error(`mcp: could not register catalogue — ${errorMessage(error)}`);
		}
	}

	private updateConnectionStatus(): void {
		const ctx = this.reportContext;
		if (!ctx || this.states.size === 0 || this.closing) return;

		const states = [...this.states.values()];
		const total = states.length;
		const connected = states.filter((state) => state.status === "ready").length;
		const failed = states.filter((state) => state.status === "failed").length;
		const pending = total - connected - failed;

		if (pending > 0) {
			const unavailable = failed > 0 ? ` · ${failed} unavailable` : "";
			ctx.ui.setStatus(MCP_STATUS_KEY, `MCP ${connected}/${total} connected${unavailable} · connecting…`);
			return;
		}

		if (this.announcedReadyEpoch === this.epoch) return;
		this.announcedReadyEpoch = this.epoch;
		const tools = states
			.filter((state) => state.status === "ready")
			.reduce((sum, state) => sum + state.catalog.length, 0);
		const serverLabel = total === 1 ? "server" : "servers";
		const toolLabel = tools === 1 ? "tool" : "tools";

		if (failed === 0) {
			ctx.ui.setStatus(MCP_STATUS_KEY, `✓ MCP ${connected}/${total} connected`);
			this.report(ctx, `✓ MCP connected — ${connected} ${serverLabel}, ${tools} ${toolLabel} ready`, "info");
			return;
		}

		ctx.ui.setStatus(MCP_STATUS_KEY, `⚠ MCP ${connected}/${total} connected · ${failed} unavailable`);
		if (connected === 0) {
			this.report(ctx, `MCP unavailable — all ${total} ${serverLabel} failed; run /mcp for details`, "warning");
			return;
		}
		this.report(
			ctx,
			`MCP ready — ${connected}/${total} ${serverLabel} connected, ${failed} unavailable, ${tools} ${toolLabel} ready; run /mcp for details`,
			"warning",
		);
	}

	private applyToolModes(): void {
		const eager = new Set<string>();
		if (this.finderRegistered && this.states.size > 0) eager.add(FINDER_TOOL_NAME);
		for (const state of this.states.values()) {
			if (state.entry.toolMode !== "eager") continue;
			for (const tool of this.registered.get(state) ?? []) eager.add(tool.name);
		}
		const withhold = new Set([...this.owned].filter((name) => !eager.has(name)));
		const active = this.pi.getActiveTools();
		const next = active.filter((name) => !withhold.has(name));
		if (this.finderRegistered && this.states.size > 0 && !next.includes(FINDER_TOOL_NAME))
			next.push(FINDER_TOOL_NAME);
		if (next.length !== active.length || next.some((name, index) => name !== active[index]))
			this.pi.setActiveTools(next);
	}

	private isLive(epoch: number): boolean {
		return !this.closing && this.epoch === epoch;
	}

	private isCurrentState(state: ServerState): boolean {
		return this.isLive(this.epoch) && this.states.get(state.serverName) === state;
	}

	private isCurrent(state: ServerState, epoch: number, operation: number): boolean {
		return this.isLive(epoch) && this.states.get(state.serverName) === state && state.operation === operation;
	}
}

export default function mcpExtension(pi: ExtensionAPI): void {
	const manager = new McpManager(pi);
	let configPath = resolveConfigPath(getAgentDir());
	let configDefaults: BridgeConfig["defaults"] | undefined;
	let firstAgentStartEpoch = -1;

	pi.on("session_start", async (_event, ctx) => {
		firstAgentStartEpoch = -1;
		let config: BridgeConfig;
		try {
			config = await loadBridgeConfig(getAgentDir());
		} catch (error) {
			report(ctx, `mcp: ${errorMessage(error)}`, "error");
			await manager.stop();
			return;
		}
		configPath = config.path;
		configDefaults = config.defaults;
		if (config.present && config.servers.length > 0) {
			for (const warning of config.warnings) report(ctx, `mcp: ${warning}`, "warning");
			const serverLabel = config.servers.length === 1 ? "server" : "servers";
			report(ctx, `mcp: connecting ${config.servers.length} ${serverLabel} in the background`, "info");
		}
		await manager.beginSession(config, ctx);
	});

	pi.on("before_agent_start", async (event) => {
		if (firstAgentStartEpoch !== manager.currentEpoch) {
			firstAgentStartEpoch = manager.currentEpoch;
			await manager.awaitInstructions();
		}
		const instructions = manager.buildInstructionsBlock();
		if (!instructions) return;
		return { systemPrompt: `${event.systemPrompt}\n\n${instructions}` };
	});

	pi.on("session_shutdown", async () => {
		await manager.stop();
	});

	pi.registerCommand("mcp", {
		description: "Show MCP servers and their tools",
		handler: async (_args, ctx) => {
			ctx.ui.notify(manager.formatStatus(configPath, configDefaults), "info");
		},
	});
}

function awaitSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(new McpError("MCP request was cancelled."));
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(new McpError("MCP request was cancelled."));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

/** notify is harmless without a UI; stderr avoids corrupting print-mode stdout. */
function report(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error"): void {
	if (ctx.hasUI) {
		ctx.ui.notify(message, level);
		return;
	}
	if (level !== "info") console.error(message);
}

export const __testing = {
	CatalogCache,
	awaitSignal,
};
