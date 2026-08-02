import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { AgentToolResult, ExtensionAPI } from "../../core/extensions/types.ts";
import { discoverExportCandidates } from "./export.ts";
import type { HubEnvironment } from "./operations.ts";
import {
	formatSearchResults,
	formatStatus,
	hubStatus,
	importBundle,
	publishBundle,
	removeBundle,
	searchBundles,
	setBundleEnabled,
} from "./operations.ts";

const RELOAD_HINT = "The change applies after the user restarts phi or runs /reload.";

function textResult(text: string, details: unknown): AgentToolResult<unknown> {
	return { content: [{ type: "text", text }], details };
}

/**
 * Agent-facing wrappers over the same core the `/hub` command uses. Results are
 * written so the model can act on them without a second lookup.
 */
export function registerHubTools(pi: ExtensionAPI, getEnvironment: (cwd: string) => HubEnvironment): void {
	pi.registerTool({
		name: "hub_status",
		label: "Hub Status",
		description:
			"Show the phi hub connection and every bundle imported on this machine, with version, enabled state, and link health.",
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const status = await hubStatus(getEnvironment(ctx.cwd));
			return textResult(formatStatus(status), status);
		},
	});

	pi.registerTool({
		name: "hub_search",
		label: "Hub Search",
		description:
			"Search the phi hub for shareable bundles of agent configuration (skills, extensions, prompts, themes, instructions, settings).",
		parameters: Type.Object({
			query: Type.Optional(Type.String({ description: "Free-text search over titles, descriptions, and tags" })),
			kind: Type.Optional(Type.String({ description: "Filter by bundle kind, e.g. skill, extension, theme" })),
			owner: Type.Optional(Type.String({ description: "Filter by owner handle" })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const results = await searchBundles(
				getEnvironment(ctx.cwd),
				{ q: params.query, kind: params.kind, owner: params.owner },
				signal,
			);
			const text =
				results.length === 0
					? "No bundles matched. Try a broader query or omit the kind/owner filters."
					: `${formatSearchResults(results)}\n\nImport one with hub_import using its owner/slug reference.`;
			return textResult(text, { results });
		},
	});

	pi.registerTool({
		name: "hub_import",
		label: "Hub Import",
		description:
			"Import a phi hub bundle into the isolated bundle store and link it with a single packages entry in global settings. Never writes into the user's own skills/extensions directories.",
		parameters: Type.Object({
			ref: Type.String({ description: 'Bundle reference: "owner/slug", optionally pinned as "owner/slug@3"' }),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const result = await importBundle(getEnvironment(ctx.cwd), params.ref, signal);
			const lines = [
				`Imported ${result.key} v${result.version} (${result.fileCount} files) to ${result.path}.`,
				result.kinds.length > 0 ? `Contains: ${result.kinds.join(", ")}.` : "",
				result.previousVersion !== undefined ? `Replaced v${result.previousVersion}.` : "",
				result.enabled
					? `The bundle is enabled and its resources load after a reload. ${RELOAD_HINT}`
					: "The bundle was previously disabled and stays disabled; use hub_toggle with action=enable.",
				result.hasSettingsFragment
					? "It also ships a settings fragment. Settings are never auto-applied; tell the user to run /hub apply-settings to review the diff."
					: "",
			];
			return textResult(lines.filter(Boolean).join("\n"), result);
		},
	});

	pi.registerTool({
		name: "hub_toggle",
		label: "Hub Toggle",
		description:
			"Enable, disable, or remove an imported phi hub bundle. Disable only removes the settings link; files and state stay so it can be re-enabled.",
		parameters: Type.Object({
			ref: Type.String({ description: 'Imported bundle reference, "owner/slug"' }),
			action: StringEnum(["enable", "disable", "remove"] as const, { description: "What to do with the bundle" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const env = getEnvironment(ctx.cwd);
			if (params.action === "remove") {
				const removed = await removeBundle(env, params.ref);
				return textResult(
					`Removed ${removed.key} (was v${removed.version}): unlinked, store directory deleted, state row dropped. ${RELOAD_HINT}`,
					removed,
				);
			}
			const enable = params.action === "enable";
			const result = await setBundleEnabled(env, params.ref, enable);
			const detail = enable
				? "its resources load from the isolated store"
				: "its packages entry was removed; files and state are untouched";
			return textResult(`${enable ? "Enabled" : "Disabled"} ${result.key} — ${detail}. ${RELOAD_HINT}`, result);
		},
	});

	pi.registerTool({
		name: "hub_publish",
		label: "Hub Publish",
		description:
			"Publish local phi configuration to the hub as a bundle version. Call hub_status first if unsure what exists; the exportable item ids are listed in the error when an unknown id is passed. Credentials are refused before upload.",
		parameters: Type.Object({
			slug: Type.String({ description: "Bundle slug, lowercase letters, digits, and dashes" }),
			title: Type.String({ description: "Human-readable bundle title" }),
			description: Type.String({ description: "One or two sentences on what the bundle gives you" }),
			items: Type.Array(Type.String(), {
				description: 'Exportable item ids to include, e.g. "skills/my-skill" or "settings/settings.json"',
			}),
			kind: Type.Optional(Type.String({ description: "Override the inferred bundle kind" })),
			tags: Type.Optional(Type.Array(Type.String())),
			changelog: Type.Optional(Type.String({ description: "Changelog for this version" })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const env = getEnvironment(ctx.cwd);
			const candidates = await discoverExportCandidates(env.paths, env.storage);
			const available = candidates.map((candidate) => candidate.id);
			const unknown = params.items.filter((item) => !available.includes(item));
			if (unknown.length > 0) {
				throw new Error(
					`Unknown exportable items: ${unknown.join(", ")}. Available items: ${available.join(", ") || "(none)"}`,
				);
			}
			const picked = candidates.filter((candidate) => params.items.includes(candidate.id));
			const result = await publishBundle(
				env,
				{
					slug: params.slug,
					title: params.title,
					description: params.description,
					kind: params.kind,
					tags: params.tags,
					changelog: params.changelog,
					candidates: picked,
				},
				signal,
			);
			return textResult(
				`Published ${result.key} v${result.version} (${result.fileCount} files, kind ${result.kind}). Others import it with: /hub import ${result.key}`,
				result,
			);
		},
	});
}
