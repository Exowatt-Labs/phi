import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { asRecord, safeJsonParse } from "./json.ts";
import type { McpServerIdentity, McpToolInfo } from "./protocol.ts";

/** Bump this when the on-disk representation changes incompatibly. */
export const CATALOG_CACHE_VERSION = 1;
export const CATALOG_CACHE_FILE_NAME = "mcp-catalog-v1.json";
/** A catalogue is useful across restarts, but never trusted indefinitely. */
export const DEFAULT_CATALOG_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const CATALOG_CACHE_TTL_MS = DEFAULT_CATALOG_CACHE_TTL_MS;

export interface CachedCatalog {
	serverName: string;
	fingerprint: string;
	timestamp: number;
	identity?: McpServerIdentity;
	tools: McpToolInfo[];
}

interface CacheDocument {
	version: number;
	servers: CachedCatalog[];
}

export function catalogCachePath(agentDir: string): string {
	return join(agentDir, "cache", CATALOG_CACHE_FILE_NAME);
}

/**
 * Read only the deliberately narrow catalogue shape. Unknown fields are
 * ignored, so even a hand-edited cache cannot turn into a config source.
 */
export async function loadCatalogCache(
	agentDir: string,
	now = Date.now(),
	ttlMs = DEFAULT_CATALOG_CACHE_TTL_MS,
): Promise<Map<string, CachedCatalog>> {
	try {
		const raw = await readFile(catalogCachePath(agentDir), "utf8");
		const document = asRecord(safeJsonParse(raw));
		if (document?.version !== CATALOG_CACHE_VERSION || !Array.isArray(document.servers)) return new Map();

		const result = new Map<string, CachedCatalog>();
		for (const value of document.servers) {
			const entry = parseCachedCatalog(value, now, ttlMs);
			if (entry) result.set(entry.serverName, entry);
		}
		return result;
	} catch {
		return new Map();
	}
}

export class CatalogCache {
	private readonly entries: Map<string, CachedCatalog>;
	private readonly agentDir: string;
	private writeChain: Promise<void> = Promise.resolve();

	private constructor(agentDir: string, entries: Map<string, CachedCatalog>) {
		this.agentDir = agentDir;
		this.entries = entries;
	}

	static async open(agentDir: string, now = Date.now(), ttlMs = DEFAULT_CATALOG_CACHE_TTL_MS): Promise<CatalogCache> {
		return new CatalogCache(agentDir, await loadCatalogCache(agentDir, now, ttlMs));
	}

	get(serverName: string, fingerprint: string): CachedCatalog | undefined {
		const entry = this.entries.get(serverName);
		return entry?.fingerprint === fingerprint ? cloneCatalog(entry) : undefined;
	}

	async put(entry: CachedCatalog): Promise<void> {
		this.entries.set(entry.serverName, cloneCatalog(entry));
		await this.persist();
	}

	async remove(serverName: string): Promise<void> {
		this.entries.delete(serverName);
		await this.persist();
	}

	/** Wait for an already queued atomic write before a session directory is removed. */
	async flush(): Promise<void> {
		await this.writeChain;
	}

	/** Best effort: cache failure must never turn a working MCP connection into an error. */
	private async persist(): Promise<void> {
		const document: CacheDocument = {
			version: CATALOG_CACHE_VERSION,
			servers: [...this.entries.values()].map(cloneCatalog).sort((a, b) => a.serverName.localeCompare(b.serverName)),
		};
		const serialized = `${JSON.stringify(document, null, 2)}\n`;
		const cachePath = catalogCachePath(this.agentDir);
		const cacheDir = join(this.agentDir, "cache");
		const tempPath = `${cachePath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;

		const write = async (): Promise<void> => {
			try {
				await mkdir(cacheDir, { recursive: true, mode: 0o700 });
				await writeFile(tempPath, serialized, { encoding: "utf8", mode: 0o600, flag: "wx" });
				await chmod(tempPath, 0o600);
				await rename(tempPath, cachePath);
				await chmod(cachePath, 0o600);
			} catch {
				try {
					await rename(tempPath, `${tempPath}.failed`);
				} catch {
					// Ignore cleanup failures. The cache is opportunistic.
				}
			}
		};

		const next = this.writeChain.then(write, write);
		this.writeChain = next.catch(() => undefined);
		await next;
	}
}

function parseCachedCatalog(value: unknown, now: number, ttlMs: number): CachedCatalog | undefined {
	const record = asRecord(value);
	if (!record) return undefined;
	const serverName = typeof record.serverName === "string" ? record.serverName : undefined;
	const fingerprint = typeof record.fingerprint === "string" ? record.fingerprint : undefined;
	const timestamp = typeof record.timestamp === "number" ? record.timestamp : undefined;
	if (!serverName || !fingerprint || timestamp === undefined || !Number.isFinite(timestamp)) return undefined;
	if (timestamp > now || now - timestamp > ttlMs) return undefined;
	if (!Array.isArray(record.tools)) return undefined;

	const tools: McpToolInfo[] = [];
	for (const value of record.tools) {
		const tool = parseCachedTool(value);
		if (tool) tools.push(tool);
	}
	if (tools.length !== record.tools.length) return undefined;

	const identity = parseIdentity(record.identity);
	return { serverName, fingerprint, timestamp, identity, tools };
}

function parseCachedTool(value: unknown): McpToolInfo | undefined {
	const record = asRecord(value);
	if (typeof record?.name !== "string" || !record.name) return undefined;
	if (typeof record.inputSchema !== "object" || record.inputSchema === null || Array.isArray(record.inputSchema)) {
		return undefined;
	}
	const inputSchema = { ...(record.inputSchema as Record<string, unknown>) };
	inputSchema.type = "object";
	if (!asRecord(inputSchema.properties)) inputSchema.properties = {};
	if (!Array.isArray(inputSchema.required)) inputSchema.required = [];
	return {
		name: record.name,
		title: typeof record.title === "string" ? record.title : undefined,
		description: typeof record.description === "string" ? record.description : undefined,
		inputSchema,
	};
}

function parseIdentity(value: unknown): McpServerIdentity | undefined {
	const record = asRecord(value);
	if (!record) return undefined;
	const protocolVersion = typeof record.protocolVersion === "string" ? record.protocolVersion : undefined;
	if (!protocolVersion) return undefined;
	return {
		protocolVersion,
		serverName: typeof record.serverName === "string" ? record.serverName : undefined,
		serverVersion: typeof record.serverVersion === "string" ? record.serverVersion : undefined,
		instructions: typeof record.instructions === "string" ? record.instructions : undefined,
	};
}

function cloneCatalog(entry: CachedCatalog): CachedCatalog {
	return {
		serverName: entry.serverName,
		fingerprint: entry.fingerprint,
		timestamp: entry.timestamp,
		identity: entry.identity ? { ...entry.identity } : undefined,
		tools: entry.tools.map((tool) => ({
			...tool,
			inputSchema: structuredClone(tool.inputSchema),
		})),
	};
}
