import type { McpClient } from "./client.ts";
import type { ServerEntry } from "./config.ts";
import type { McpServerIdentity, McpToolInfo } from "./protocol.ts";

export type ServerConnectionStatus = "idle" | "cached" | "connecting" | "ready" | "failed" | "closed";

/** The narrow surface shared by proxy tools and the finder. */
export interface McpServerRuntime {
	readonly entry: ServerEntry;
	readonly serverName: string;
	readonly status: ServerConnectionStatus;
	readonly catalog: readonly McpToolInfo[];
	readonly identity: McpServerIdentity | undefined;
	readonly error: string | undefined;
	ensureConnection(signal?: AbortSignal): Promise<McpClient>;
	refreshCatalog(): Promise<void>;
}

export interface McpFinderRuntime {
	getServers(): readonly McpServerRuntime[];
	getCatalogEntries(): readonly FinderCatalogEntry[];
	ensureServer(serverName: string): Promise<McpServerRuntime>;
	describeInventory(): string;
}

export interface FinderCatalogEntry {
	name: string;
	serverName: string;
	description: string;
}
