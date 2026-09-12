import { spawn } from "node:child_process";
import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { checkForPhiUpdate, PHI_UPDATE_BASE_URL, type PhiRelease } from "./version.ts";

type PhiUpdate = NonNullable<Awaited<ReturnType<typeof checkForPhiUpdate>>>;

/**
 * Shell that fetches the installer and runs it. Deliberately not `curl | sh`:
 * with a pipe, a failed download leaves `sh` reading empty stdin and exiting 0,
 * so the upgrade would report success having installed nothing. Download to a
 * temp file first and run `sh` only once curl has succeeded; the exit status
 * is the installer's (or curl's).
 */
export const PHI_UPGRADE_SHELL_SCRIPT = [
	// Plain mktemp (no template) honours TMPDIR on both BSD and GNU.
	'tmp="$(mktemp)" || exit 1',
	"trap 'rm -f \"$tmp\"' EXIT INT TERM",
	'curl -fsSL "$1" -o "$tmp" || { echo "phi-upgrade: download failed: $1" >&2; exit 1; }',
	'[ -s "$tmp" ] || { echo "phi-upgrade: downloaded installer is empty: $1" >&2; exit 1; }',
	'PHI_INSTALL_BASE_URL="$2" sh "$tmp"',
].join("\n");

/** The one-liner a human runs when phi cannot upgrade itself. */
export function getPhiInstallerCommand(
	appName = "phi",
	downloadsBaseUrl = process.env.PHI_UPDATE_BASE_URL ?? PHI_UPDATE_BASE_URL,
): string {
	return `curl -fsSL ${downloadsBaseUrl.replace(/\/+$/, "")}/${appName}-install.sh | sh`;
}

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
		/** Install exactly this release instead of asking `checkForUpdate` (CLI `--force`). */
		release?: PhiRelease;
		/** Stream the installer to the terminal instead of capturing it (CLI use). */
		inheritStdio?: boolean;
	} = {},
): Promise<string> {
	let release = options.release;
	if (!release) {
		const update = await (options.checkForUpdate ?? checkForPhiUpdate)();
		if (!update) throw new NoNewerPhiReleaseError();
		release = update.latest;
	}
	if (release.installer !== "phi-install.sh") {
		throw new Error(`unsupported phi installer in feed metadata: ${release.installer}`);
	}

	const downloadsBaseUrl = process.env.PHI_UPDATE_BASE_URL ?? PHI_UPDATE_BASE_URL;
	const archiveBaseUrl = options.archiveBaseUrl ?? getPhiArchiveBaseUrl(release.releaseId, downloadsBaseUrl);
	const installerUrl = options.installerUrl ?? process.env.PHI_INSTALLER_URL ?? `${archiveBaseUrl}/phi-install.sh`;
	const inheritStdio = options.inheritStdio === true;
	return await new Promise<string>((resolve, reject) => {
		const child = spawn("sh", ["-c", PHI_UPGRADE_SHELL_SCRIPT, "phi-upgrade", installerUrl, archiveBaseUrl], {
			stdio: inheritStdio ? ["ignore", "inherit", "inherit"] : ["ignore", "pipe", "pipe"],
			env: process.env,
		});
		let output = "";
		const collect = (chunk: Buffer) => {
			output = (output + chunk.toString()).slice(-16_384);
		};
		child.stdout?.on("data", collect);
		child.stderr?.on("data", collect);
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
				ctx.ui.theme.fg(
					"warning",
					`newer phi available (${update.latest.releaseId}) · upgrade with /upgrade or \`phi update self\``,
				),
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
