import { spawn } from "node:child_process";
import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { checkForPhiUpdate, PHI_UPDATE_BASE_URL } from "./version.ts";

type PhiUpdate = NonNullable<Awaited<ReturnType<typeof checkForPhiUpdate>>>;

export class NoNewerPhiReleaseError extends Error {
	constructor() {
		super("No strictly newer phi release is available; refusing to reinstall or downgrade.");
		this.name = "NoNewerPhiReleaseError";
	}
}

export function getPhiArchiveBaseUrl(releaseId: string, downloadsBaseUrl = PHI_UPDATE_BASE_URL): string {
	const downloadsBase = downloadsBaseUrl.replace(/\/+$/, "");
	if (!downloadsBase.endsWith("/downloads"))
		throw new Error(`phi update base URL must end in /downloads: ${downloadsBase}`);
	const feedRoot = downloadsBase.slice(0, -"/downloads".length);
	return `${feedRoot}/archive/phi/${encodeURIComponent(releaseId)}/downloads`;
}

export async function runPhiUpgrade(
	options: {
		installerUrl?: string;
		archiveBaseUrl?: string;
		checkForUpdate?: () => Promise<PhiUpdate | undefined>;
	} = {},
): Promise<string> {
	const update = await (options.checkForUpdate ?? checkForPhiUpdate)();
	if (!update) throw new NoNewerPhiReleaseError();
	if (update.latest.installer !== "phi-install.sh") {
		throw new Error(`unsupported phi installer in feed metadata: ${update.latest.installer}`);
	}

	const downloadsBaseUrl = process.env.PHI_UPDATE_BASE_URL ?? PHI_UPDATE_BASE_URL;
	const archiveBaseUrl = options.archiveBaseUrl ?? getPhiArchiveBaseUrl(update.latest.releaseId, downloadsBaseUrl);
	const installerUrl = options.installerUrl ?? process.env.PHI_INSTALLER_URL ?? `${archiveBaseUrl}/phi-install.sh`;
	return await new Promise<string>((resolve, reject) => {
		const child = spawn(
			"sh",
			["-c", 'curl -fsSL "$1" | PHI_INSTALL_BASE_URL="$2" sh', "phi-upgrade", installerUrl, archiveBaseUrl],
			{
				stdio: ["ignore", "pipe", "pipe"],
				env: process.env,
			},
		);
		let output = "";
		const collect = (chunk: Buffer) => {
			output = (output + chunk.toString()).slice(-16_384);
		};
		child.stdout.on("data", collect);
		child.stderr.on("data", collect);
		child.once("error", reject);
		child.once("exit", (code, signal) => {
			if (code === 0) resolve(output.trim());
			else {
				const reason = signal ? `installer stopped by ${signal}` : `installer exited with status ${code ?? "?"}`;
				reject(new Error(output.trim() ? `${reason}: ${output.trim()}` : reason));
			}
		});
	});
}

export default function updaterExtension(pi: ExtensionAPI): void {
	let updateNoticeKey: string | undefined;
	let sessionGeneration = 0;

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		const generation = ++sessionGeneration;
		void checkForPhiUpdate().then((update) => {
			if (!update || generation !== sessionGeneration) return;
			updateNoticeKey = "phi-update";
			ctx.ui.setStatus(
				updateNoticeKey,
				ctx.ui.theme.fg("warning", `newer phi available (${update.latest.releaseId}) · upgrade with /upgrade`),
			);
		});
	});

	pi.on("session_shutdown", (_event, ctx) => {
		sessionGeneration++;
		if (updateNoticeKey) ctx.ui.setStatus(updateNoticeKey, undefined);
	});

	pi.registerCommand("upgrade", {
		description: "Install the latest phi release from the internal Forca feed",
		acceptsArgs: false,
		handler: async (_args, ctx) => {
			ctx.ui.notify("Installing the latest phi release…", "info");
			try {
				await runPhiUpgrade();
				if (updateNoticeKey) ctx.ui.setStatus(updateNoticeKey, undefined);
				ctx.ui.notify("phi upgraded successfully. Restart phi to use the new release.", "info");
			} catch (error) {
				if (error instanceof NoNewerPhiReleaseError) {
					ctx.ui.notify(error.message, "info");
					return;
				}
				ctx.ui.notify(`phi upgrade failed: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});
}
