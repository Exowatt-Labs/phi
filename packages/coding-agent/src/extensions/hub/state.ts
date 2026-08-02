import { mkdir, readFile, writeFile } from "fs/promises";
import { dirname } from "path";
import { asRecord, readBoolean, readNumber, readString, readStringArray } from "./json.ts";

/** One row of `hub/state.json`, keyed by `owner/slug`. */
export interface HubBundleState {
	version: number;
	enabled: boolean;
	/** Absolute path of the materialized version dir; the linked packages entry. */
	path: string;
	/** Top-level resource dirs present in the bundle (skills, instructions, ...). */
	kinds: string[];
	title?: string;
	importedAt?: string;
	/** True once `/hub apply-settings` merged this bundle's settings fragment. */
	settingsApplied?: boolean;
}

export type HubState = Record<string, HubBundleState>;

export async function readHubState(statePath: string): Promise<HubState> {
	let raw: string;
	try {
		raw = await readFile(statePath, "utf-8");
	} catch {
		return {};
	}

	let parsed: Record<string, unknown> | undefined;
	try {
		parsed = asRecord(JSON.parse(raw));
	} catch {
		throw new Error(`${statePath} is not valid JSON. Fix or delete it to recover hub state.`);
	}
	if (!parsed) return {};

	const state: HubState = {};
	for (const [key, value] of Object.entries(parsed)) {
		const row = asRecord(value);
		const version = readNumber(row, "version");
		const path = readString(row, "path");
		if (version === undefined || !path) continue;
		state[key] = {
			version,
			enabled: readBoolean(row, "enabled") ?? false,
			path,
			kinds: readStringArray(row, "kinds") ?? [],
			title: readString(row, "title"),
			importedAt: readString(row, "importedAt"),
			settingsApplied: readBoolean(row, "settingsApplied"),
		};
	}
	return state;
}

export async function writeHubState(statePath: string, state: HubState): Promise<void> {
	await mkdir(dirname(statePath), { recursive: true });
	const ordered: HubState = {};
	for (const key of Object.keys(state).sort()) {
		ordered[key] = state[key];
	}
	await writeFile(statePath, `${JSON.stringify(ordered, null, 2)}\n`, "utf-8");
}

/** Import (or re-import) a bundle. Enabled is the post-import truth, not a merge. */
export function withImported(state: HubState, key: string, row: HubBundleState): HubState {
	return { ...state, [key]: { ...row } };
}

/** Enable/disable keeps files and state; only the settings link changes. */
export function withEnabled(state: HubState, key: string, enabled: boolean): HubState {
	const row = state[key];
	if (!row) throw new Error(`${key} is not imported. Run /hub import ${key} first.`);
	return { ...state, [key]: { ...row, enabled } };
}

export function withSettingsApplied(state: HubState, key: string, applied: boolean): HubState {
	const row = state[key];
	if (!row) throw new Error(`${key} is not imported. Run /hub import ${key} first.`);
	return { ...state, [key]: { ...row, settingsApplied: applied } };
}

export function withRemoved(state: HubState, key: string): HubState {
	if (!(key in state)) return state;
	const next = { ...state };
	delete next[key];
	return next;
}
