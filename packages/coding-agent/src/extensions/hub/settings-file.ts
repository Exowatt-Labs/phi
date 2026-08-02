import type { PackageSource, SettingsStorage } from "../../core/settings-manager.ts";
import { asRecord } from "./json.ts";

/**
 * Every write to the user's global `settings.json` goes through pi's own
 * `SettingsStorage`, so the hub inherits its lock-and-read-modify-write
 * behaviour and its 2-space JSON formatting. The hub only ever touches the
 * `packages` array (link/unlink) or an explicitly approved settings fragment.
 */

export type SettingsDocument = Record<string, unknown> & { packages?: PackageSource[] };

function parseSettingsDocument(current: string | undefined): SettingsDocument {
	if (!current || current.trim() === "") return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(current);
	} catch {
		throw new Error("Global settings.json is not valid JSON. Fix it before running hub commands.");
	}
	const record = asRecord(parsed);
	if (!record) {
		throw new Error("Global settings.json must contain a JSON object.");
	}
	return record as SettingsDocument;
}

function packageSourceValue(entry: PackageSource): string | undefined {
	if (typeof entry === "string") return entry;
	const source = asRecord(entry)?.source;
	return typeof source === "string" ? source : undefined;
}

export function readGlobalSettings(storage: SettingsStorage): SettingsDocument {
	let document: SettingsDocument = {};
	storage.withLock("global", (current) => {
		document = parseSettingsDocument(current);
		return undefined;
	});
	return document;
}

/** Every package source currently listed in global settings. */
export function readLinkedPackagePaths(storage: SettingsStorage): string[] {
	const packages = readGlobalSettings(storage).packages ?? [];
	return packages.map(packageSourceValue).filter((value): value is string => value !== undefined);
}

/**
 * Apply a `packages` mutation. Returning `undefined` from `mutate` means "no
 * change", which skips the write entirely so an unrelated settings file is
 * never rewritten.
 */
function updatePackages(
	storage: SettingsStorage,
	mutate: (packages: PackageSource[]) => PackageSource[] | undefined,
): boolean {
	let changed = false;
	storage.withLock("global", (current) => {
		const document = parseSettingsDocument(current);
		const packages = Array.isArray(document.packages) ? [...document.packages] : [];
		const next = mutate(packages);
		if (!next) return undefined;
		document.packages = next;
		changed = true;
		return JSON.stringify(document, null, 2);
	});
	return changed;
}

/** Add one absolute store path to `packages`. Idempotent. */
export function linkPackage(storage: SettingsStorage, packagePath: string): boolean {
	return updatePackages(storage, (packages) => {
		if (packages.some((entry) => packageSourceValue(entry) === packagePath)) return undefined;
		return [...packages, packagePath];
	});
}

/** Remove that one entry and nothing else. Idempotent. */
export function unlinkPackage(storage: SettingsStorage, packagePath: string): boolean {
	return updatePackages(storage, (packages) => {
		const next = packages.filter((entry) => packageSourceValue(entry) !== packagePath);
		return next.length === packages.length ? undefined : next;
	});
}

/** Repoint an existing entry in place so an upgrade never leaves both versions linked. */
export function relinkPackage(storage: SettingsStorage, previousPath: string, nextPath: string): boolean {
	return updatePackages(storage, (packages) => {
		const withoutBoth = packages.filter((entry) => {
			const value = packageSourceValue(entry);
			return value !== previousPath && value !== nextPath;
		});
		return [...withoutBoth, nextPath];
	});
}

/** Recursive merge used for approved settings fragments; the overlay wins on leaves. */
export function deepMergeJson(
	base: Record<string, unknown>,
	overlay: Record<string, unknown>,
): Record<string, unknown> {
	const result: Record<string, unknown> = { ...base };
	for (const [key, overlayValue] of Object.entries(overlay)) {
		const overlayRecord = asRecord(overlayValue);
		const baseRecord = asRecord(result[key]);
		result[key] = overlayRecord && baseRecord ? deepMergeJson(baseRecord, overlayRecord) : overlayValue;
	}
	return result;
}

/** Merge an approved fragment into global settings. Never called without an explicit user OK. */
export function mergeIntoGlobalSettings(storage: SettingsStorage, fragment: Record<string, unknown>): void {
	storage.withLock("global", (current) => {
		const document = parseSettingsDocument(current);
		return JSON.stringify(deepMergeJson(document, fragment), null, 2);
	});
}

/** Restore a previously backed-up settings.json verbatim. */
export function replaceGlobalSettings(storage: SettingsStorage, contents: string): void {
	parseSettingsDocument(contents);
	storage.withLock("global", () => contents);
}
