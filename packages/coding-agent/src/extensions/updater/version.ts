import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getPackageDir } from "../../config.ts";

export const PHI_UPDATE_BASE_URL = "https://forca.apps.exowatt.com/downloads";
const VERSION_MANIFEST_NAME = "versions.json";
const LOCAL_RELEASE_NAME = "phi-version.json";
const DEFAULT_TIMEOUT_MS = 3000;

export interface PhiRelease {
	version: string;
	releaseId: string;
	commit: string;
	publishedAt: string;
	installer: string;
}

export interface PhiVersionsManifest {
	schemaVersion: 1;
	channel: string;
	latest: PhiRelease;
}

function parseRelease(value: unknown): PhiRelease | undefined {
	if (!value || typeof value !== "object") return undefined;
	const release = value as Record<string, unknown>;
	for (const key of ["version", "releaseId", "commit", "publishedAt", "installer"] as const) {
		if (typeof release[key] !== "string" || !release[key].trim()) return undefined;
	}
	return {
		version: release.version as string,
		releaseId: release.releaseId as string,
		commit: release.commit as string,
		publishedAt: release.publishedAt as string,
		installer: release.installer as string,
	};
}

export function parseVersionsManifest(value: unknown): PhiVersionsManifest | undefined {
	if (!value || typeof value !== "object") return undefined;
	const manifest = value as Record<string, unknown>;
	const latest = parseRelease(manifest.latest);
	if (manifest.schemaVersion !== 1 || typeof manifest.channel !== "string" || !latest) return undefined;
	return { schemaVersion: 1, channel: manifest.channel, latest };
}

export function isDifferentRelease(current: PhiRelease | undefined, latest: PhiRelease): boolean {
	return current !== undefined && current.releaseId !== latest.releaseId;
}

export async function readCurrentPhiRelease(packageDir = getPackageDir()): Promise<PhiRelease | undefined> {
	try {
		return parseRelease(JSON.parse(await readFile(join(packageDir, LOCAL_RELEASE_NAME), "utf8")));
	} catch {
		return undefined;
	}
}

export async function fetchLatestPhiRelease(
	options: { baseUrl?: string; timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<PhiRelease | undefined> {
	if (process.env.PI_OFFLINE) return undefined;
	const baseUrl = (options.baseUrl ?? process.env.PHI_UPDATE_BASE_URL ?? PHI_UPDATE_BASE_URL).replace(/\/+$/, "");
	const response = await (options.fetchImpl ?? fetch)(`${baseUrl}/${VERSION_MANIFEST_NAME}`, {
		headers: { accept: "application/json" },
		signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
	});
	if (!response.ok) return undefined;
	return parseVersionsManifest(await response.json())?.latest;
}

export async function checkForPhiUpdate(): Promise<{ current: PhiRelease; latest: PhiRelease } | undefined> {
	try {
		const [current, latest] = await Promise.all([readCurrentPhiRelease(), fetchLatestPhiRelease()]);
		if (!current || !latest || !isDifferentRelease(current, latest)) return undefined;
		return { current, latest };
	} catch {
		return undefined;
	}
}
