import { spawn } from "node:child_process";
import { join } from "node:path";
import { getAgentDir, getPackageDir } from "../../config.ts";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { SettingsManager } from "../../core/settings-manager.ts";
import { AUTO_UPDATE_CHECK_INTERVAL_MS, autoUpdatePhi } from "./auto-update.ts";
import {
	brewUpgradePhi,
	detectHomebrewInstall,
	findBrew,
	getBrewPrefix,
	getHomebrewBaseUrl,
	getHomebrewPhiDir,
	getPhiBinDir,
	getPhiFormulaVersion,
	HOMEBREW_CHECK_TIMEOUT_MS,
	type HomebrewInstall,
	type HomebrewSystem,
	isPhiFormulaInstalled,
	nodeHomebrewSystem,
	PHI_HOMEBREW_FORMULA,
	PHI_HOMEBREW_TAP,
	type RelinkResult,
	readHomebrewPhiRelease,
	relinkBinsToHomebrew,
	runBrew,
	upgradeHomebrewPhiTo,
} from "./homebrew.ts";
import {
	checkForPhiUpdate,
	inspectPhiUpdate,
	isNewerPhiVersion,
	PHI_UPDATE_BASE_URL,
	type PhiRelease,
	type PhiUpdateCheck,
	type PhiUpdateCheckOptions,
	readCurrentPhiRelease,
} from "./version.ts";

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

/** Reported before the long-running step, so a caller can say what is happening. */
export type PhiUpgradeProgress =
	/** The Forca installer is about to run; `reinstall` when nothing newer exists (`--force`). */
	| { step: "forca"; from: PhiRelease; to: PhiRelease; reinstall: boolean }
	/** A Homebrew phi is about to run `brew update` and `brew upgrade` (`brew reinstall` with force). */
	| { step: "homebrew"; force: boolean }
	/** The Forca feed was unreachable; brew is about to take over. */
	| { step: "homebrew-fallback"; reason: string };

export type PhiUpgradeResult =
	| { status: "updated"; via: "forca"; from: PhiRelease; to: PhiRelease }
	| { status: "updated"; via: "homebrew"; from: PhiRelease | undefined; to: PhiRelease }
	/** Forca was unreachable, so phi came from Homebrew and the bin links now point there. */
	| {
			status: "switched";
			to: PhiRelease;
			forcaReason: string;
			prefix: string;
			binDir: string;
			relink: RelinkResult;
	  }
	| { status: "current"; via: "forca"; current: PhiRelease }
	| { status: "current"; via: "homebrew"; current: PhiRelease }
	/** Forca was unreachable and the formula is not newer than the running phi. */
	| { status: "current"; via: "homebrew-fallback"; current: PhiRelease; formulaVersion: string; forcaReason: string }
	| { status: "unmanaged" }
	/** The check failed and no fallback applies (PI_OFFLINE, unreadable local metadata). */
	| { status: "unavailable"; via: "forca" | "homebrew"; current: PhiRelease | undefined; reason: string }
	/** Forca was unreachable and there is no brew to fall back to. */
	| { status: "no-brew"; forcaReason: string }
	| { status: "failed"; via: "forca" | "homebrew" | "homebrew-fallback"; error: string; forcaReason?: string };

export interface PhiUpgradeOptions {
	/** Reinstall even when nothing newer is available (CLI `--force`). */
	force?: boolean;
	/** Stream installer and brew output to the terminal (CLI) instead of capturing it. */
	inheritStdio?: boolean;
	/** Runs the Forca installer for a release; defaults to `runPhiUpgrade`. */
	forcaUpgrade?: (release: PhiRelease) => Promise<unknown>;
	onProgress?: (progress: PhiUpgradeProgress) => void;
	packageDir?: string;
	inspect?: (options: PhiUpdateCheckOptions) => Promise<PhiUpdateCheck>;
	system?: HomebrewSystem;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * The one upgrade flow behind `/upgrade` and `phi update self`. A Homebrew phi
 * upgrades through brew. A Forca phi uses the Forca feed, and when that feed
 * cannot be reached, installs the formula and moves the bin links to it, so
 * the machine updates through Homebrew from then on. Never throws for an
 * expected failure; the result says what happened.
 */
export async function upgradePhi(options: PhiUpgradeOptions = {}): Promise<PhiUpgradeResult> {
	const system = options.system ?? nodeHomebrewSystem;
	const packageDir = options.packageDir ?? getPackageDir();
	const homebrew = detectHomebrewInstall(packageDir, system);
	if (homebrew) return await upgradeHomebrewManaged(homebrew, options, system);

	const check = await (options.inspect ?? inspectPhiUpdate)({ packageDir });
	switch (check.status) {
		case "unmanaged":
			return { status: "unmanaged" };
		case "unavailable":
			// Only a feed that cannot be reached falls back. PI_OFFLINE means no network
			// at all, and without local metadata there is no running version to compare.
			if (process.env.PI_OFFLINE || !check.current) {
				return { status: "unavailable", via: "forca", current: check.current, reason: check.reason };
			}
			return await fallBackToHomebrew(check.current, check.reason, packageDir, options, system);
		case "current":
			if (!options.force) return { status: "current", via: "forca", current: check.current };
			break;
		case "update":
			break;
	}

	options.onProgress?.({
		step: "forca",
		from: check.current,
		to: check.latest,
		reinstall: check.status === "current",
	});
	const forcaUpgrade =
		options.forcaUpgrade ?? ((release: PhiRelease) => runPhiUpgrade({ release, inheritStdio: options.inheritStdio }));
	try {
		await forcaUpgrade(check.latest);
	} catch (error) {
		return { status: "failed", via: "forca", error: errorMessage(error) };
	}
	return { status: "updated", via: "forca", from: check.current, to: check.latest };
}

async function upgradeHomebrewManaged(
	install: HomebrewInstall,
	options: PhiUpgradeOptions,
	system: HomebrewSystem,
): Promise<PhiUpgradeResult> {
	const before = await readHomebrewPhiRelease(install.prefix, system);
	if (process.env.PI_OFFLINE) {
		return { status: "unavailable", via: "homebrew", current: before, reason: "PI_OFFLINE is set" };
	}
	const brew = findBrew({ prefix: install.prefix }, system);
	if (!brew) return { status: "failed", via: "homebrew", error: `brew not found (looked for ${install.brew} first)` };

	const force = options.force === true;
	options.onProgress?.({ step: "homebrew", force });
	try {
		await brewUpgradePhi(brew, { force, inheritStdio: options.inheritStdio }, system);
	} catch (error) {
		return { status: "failed", via: "homebrew", error: errorMessage(error) };
	}
	const after = await readHomebrewPhiRelease(install.prefix, system);
	if (!after) {
		const missing = join(getHomebrewPhiDir(install.prefix), "phi-version.json");
		return { status: "failed", via: "homebrew", error: `brew finished, but ${missing} is missing` };
	}
	if (!force && before?.releaseId === after.releaseId) return { status: "current", via: "homebrew", current: after };
	return { status: "updated", via: "homebrew", from: before, to: after };
}

async function fallBackToHomebrew(
	current: PhiRelease,
	forcaReason: string,
	packageDir: string,
	options: PhiUpgradeOptions,
	system: HomebrewSystem,
): Promise<PhiUpgradeResult> {
	const brew = findBrew({}, system);
	if (!brew) return { status: "no-brew", forcaReason };

	const force = options.force === true;
	const run = { inheritStdio: options.inheritStdio };
	options.onProgress?.({ step: "homebrew-fallback", reason: forcaReason });
	try {
		const prefix = await getBrewPrefix(brew, system);
		await runBrew(brew, ["update"], run, system);
		// `brew install` taps on its own but `brew info` does not, so tap first or the
		// version check fails on a machine that never used the Exowatt tap.
		await runBrew(brew, ["tap", PHI_HOMEBREW_TAP], run, system);
		const formulaVersion = await getPhiFormulaVersion(brew, system);
		// --force may reinstall the same version, but never downgrade: the formula can
		// trail Forca, which publishes first.
		const formulaIsOlder = isNewerPhiVersion(current.version, formulaVersion);
		if (formulaIsOlder || (!force && !isNewerPhiVersion(formulaVersion, current.version))) {
			return { status: "current", via: "homebrew-fallback", current, formulaVersion, forcaReason };
		}
		const installed = await isPhiFormulaInstalled(brew, system);
		const action = !installed ? "install" : force ? "reinstall" : "upgrade";
		await runBrew(brew, [action, PHI_HOMEBREW_FORMULA], run, system);
		const to = await readHomebrewPhiRelease(prefix, system);
		// Never point the bin links at a keg that is not there.
		if (!to) throw new Error(`brew finished, but ${join(getHomebrewPhiDir(prefix), "phi-version.json")} is missing`);
		const binDir = getPhiBinDir(system);
		const relink = relinkBinsToHomebrew({ packageDir, prefix, binDir }, system);
		return { status: "switched", to, forcaReason, prefix, binDir, relink };
	} catch (error) {
		return { status: "failed", via: "homebrew-fallback", error: errorMessage(error), forcaReason };
	}
}

/** "from X to Y" in versions, or in release ids when only the build changed. */
function describeChange(from: PhiRelease, to: PhiRelease): string {
	return from.version !== to.version
		? `from ${from.version} to ${to.version}`
		: `from ${from.releaseId} to ${to.releaseId}`;
}

/** What the TUI shows before the long-running step of an upgrade. */
export function describePhiUpgradeProgress(progress: PhiUpgradeProgress): string {
	return progress.step === "homebrew-fallback"
		? "Forca feed unreachable, upgrading through Homebrew…"
		: "Installing the latest phi release…";
}

/**
 * User-facing outcome of `upgradePhi`, shared by `/upgrade` and `phi update self`.
 * `problems` are follow-ups the user has to do by hand (a link phi could not move).
 */
export function describePhiUpgrade(result: PhiUpgradeResult): {
	level: "info" | "warning" | "error";
	lines: string[];
	problems?: string[];
} {
	switch (result.status) {
		case "updated":
			if (result.via === "forca") {
				return {
					level: "info",
					lines: [`Updated phi from ${result.from.releaseId} to ${result.to.releaseId}. Restart phi to use it.`],
				};
			}
			if (!result.from) {
				return {
					level: "info",
					lines: [`Installed phi ${result.to.version} through Homebrew. Restart phi to use it.`],
				};
			}
			if (result.from.releaseId === result.to.releaseId) {
				return {
					level: "info",
					lines: [`Reinstalled phi ${result.to.version} through Homebrew. Restart phi to use it.`],
				};
			}
			return {
				level: "info",
				lines: [`Updated phi ${describeChange(result.from, result.to)} through Homebrew. Restart phi to use it.`],
			};
		case "switched": {
			const lines = [
				`The Forca feed was unreachable, so phi ${result.to.version} was installed from Homebrew (${PHI_HOMEBREW_FORMULA}). phi now updates through Homebrew. Restart phi to use it.`,
				...result.relink.changed.map((change) => `Linked ${change.path} to ${change.target}.`),
			];
			if (result.relink.changed.length === 0 && result.relink.errors.length === 0) {
				lines.push(
					`No phi or pi link in ${result.binDir} pointed at this install. Make sure ${join(result.prefix, "bin", "phi")} is the phi on your PATH.`,
				);
			}
			const problems = result.relink.errors.map(
				(failure) =>
					`Could not re-point ${failure.path}: ${failure.error}. Point it at ${failure.target} yourself.`,
			);
			return { level: problems.length > 0 ? "warning" : "info", lines, problems };
		}
		case "current":
			if (result.via === "forca") return { level: "info", lines: [new NoNewerPhiReleaseError().message] };
			if (result.via === "homebrew") {
				return { level: "info", lines: [`phi is already up to date (${result.current.version} from Homebrew).`] };
			}
			return {
				level: "info",
				lines: [
					`phi ${result.current.version} is up to date. The Forca feed was unreachable, and Homebrew (${PHI_HOMEBREW_FORMULA}) has ${result.formulaVersion}, which is not newer.`,
				],
			};
		case "unmanaged":
			// As before the Homebrew fallback: with no release metadata there is no newer release.
			return { level: "info", lines: [new NoNewerPhiReleaseError().message] };
		case "unavailable":
			return { level: "error", lines: [`Could not check for a phi update: ${result.reason}`] };
		case "no-brew":
			return {
				level: "error",
				lines: [
					`Could not reach the Forca feed (${result.forcaReason}), and Homebrew was not found. Connect to the Exowatt network, or install Homebrew from https://brew.sh, then try again.`,
				],
			};
		case "failed":
			if (result.via === "forca") return { level: "error", lines: [`phi upgrade failed: ${result.error}`] };
			if (result.via === "homebrew") {
				return { level: "error", lines: [`phi upgrade through Homebrew failed: ${result.error}`] };
			}
			return {
				level: "error",
				lines: [
					`The Forca feed was unreachable (${result.forcaReason}), and the Homebrew upgrade failed: ${result.error}`,
				],
			};
	}
}

/** How this phi checks for and installs updates in the background (footer notice, auto-update). */
export interface PhiUpdateRoute {
	/** Set for a Homebrew install: updates come from the public releases and brew. */
	homebrew: HomebrewInstall | undefined;
	/** Directory whose phi-version.json names the release the next `phi` starts. */
	installedDir: string;
	checkForUpdate(): Promise<PhiUpdate | undefined>;
	/** Unattended install for auto-update. Never moves a Forca phi to Homebrew. */
	install(release: PhiRelease): Promise<unknown>;
}

export function resolvePhiUpdateRoute(
	options: { packageDir?: string; system?: HomebrewSystem; fetchImpl?: typeof fetch } = {},
): PhiUpdateRoute {
	const packageDir = options.packageDir ?? getPackageDir();
	const system = options.system ?? nodeHomebrewSystem;
	const homebrew = detectHomebrewInstall(packageDir, system);
	if (!homebrew) {
		return {
			homebrew,
			installedDir: packageDir,
			checkForUpdate: () => checkForPhiUpdate({ packageDir, fetchImpl: options.fetchImpl }),
			install: (release) => runPhiUpgrade({ release }),
		};
	}
	// Compare against the keg `opt/phi` points at, not the running one: after an
	// upgrade the running Cellar dir stays behind, and must not look outdated.
	const installedDir = getHomebrewPhiDir(homebrew.prefix);
	return {
		homebrew,
		installedDir,
		checkForUpdate: () =>
			checkForPhiUpdate({
				packageDir: installedDir,
				baseUrl: getHomebrewBaseUrl(),
				timeoutMs: HOMEBREW_CHECK_TIMEOUT_MS,
				fetchImpl: options.fetchImpl,
			}),
		install: (release) => upgradeHomebrewPhiTo(homebrew, release, system),
	};
}

/**
 * Footer notice for a newer release. A Homebrew release is named by its formula
 * version, which is what `brew` shows; a Forca release by its release id, since
 * Forca also ships new builds of the same version.
 */
export function describePhiUpdateNotice(latest: PhiRelease, route: Pick<PhiUpdateRoute, "homebrew">): string {
	const release = route.homebrew ? `${latest.version} on Homebrew` : latest.releaseId;
	return `newer phi available (${release}) · /upgrade, or turn on Auto-update in /settings`;
}

/** The release this process runs: what phi-version.json said when phi started. */
let runningRelease: Promise<PhiRelease | undefined> | undefined;

export default function updaterExtension(pi: ExtensionAPI): void {
	let updateNoticeKey: string | undefined;
	let sessionGeneration = 0;
	let activeCtx: ExtensionContext | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let autoUpdateWasOn = false;
	let lastAutoCheckAt = 0;
	let autoUpdateRunning = false;
	const reportedFailures = new Set<string>();
	runningRelease ??= readCurrentPhiRelease();

	const autoUpdateEnabled = (ctx: ExtensionContext): boolean => {
		try {
			return SettingsManager.create(ctx.cwd, getAgentDir(), {
				projectTrusted: ctx.isProjectTrusted(),
			}).getAutoUpdate();
		} catch {
			return false;
		}
	};

	const showUpdateNotice = (ctx: ExtensionContext, update: PhiUpdate, route: PhiUpdateRoute) => {
		updateNoticeKey = "phi-update";
		ctx.ui.setStatus(updateNoticeKey, ctx.ui.theme.fg("warning", describePhiUpdateNotice(update.latest, route)));
	};

	/** Show "restart to use it" once the release on disk differs from the one running. */
	const showInstalledNotice = async (ctx: ExtensionContext, generation: number, installedDir: string) => {
		const [running, installed] = await Promise.all([runningRelease, readCurrentPhiRelease(installedDir)]);
		if (generation !== sessionGeneration || !running || !installed) return;
		if (installed.releaseId === running.releaseId) return;
		updateNoticeKey = "phi-update";
		ctx.ui.setStatus(
			updateNoticeKey,
			ctx.ui.theme.fg("accent", `phi ${installed.version} installed · restart phi to use it`),
		);
	};

	const runAutoUpdate = async (ctx: ExtensionContext, generation: number) => {
		if (autoUpdateRunning) return;
		autoUpdateRunning = true;
		lastAutoCheckAt = Date.now();
		try {
			// A Forca phi stays on Forca here: only /upgrade and `phi update self` move a
			// machine to Homebrew, and they say so.
			const route = resolvePhiUpdateRoute();
			const result = await autoUpdatePhi({
				checkForUpdate: route.checkForUpdate,
				upgrade: route.install,
				lockPath: join(getAgentDir(), "phi-auto-update.lock"),
			});
			if (generation !== sessionGeneration) return;
			if (result.status === "updated") {
				ctx.ui.notify(`Auto-update installed phi ${result.release.version}. Restart phi to use it.`, "info");
			} else if (result.status === "failed" && !reportedFailures.has(result.release.releaseId)) {
				reportedFailures.add(result.release.releaseId);
				ctx.ui.notify(`phi auto-update failed (will retry): ${result.error}`, "warning");
			}
			await showInstalledNotice(ctx, generation, route.installedDir);
		} catch {
			// Fail quiet; the next tick retries.
		} finally {
			autoUpdateRunning = false;
		}
	};

	const tick = () => {
		const ctx = activeCtx;
		if (!ctx) return;
		const enabled = autoUpdateEnabled(ctx);
		const justEnabled = enabled && !autoUpdateWasOn;
		autoUpdateWasOn = enabled;
		if (!enabled) return;
		if (justEnabled || Date.now() - lastAutoCheckAt >= AUTO_UPDATE_CHECK_INTERVAL_MS) {
			void runAutoUpdate(ctx, sessionGeneration);
		}
	};

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		const generation = ++sessionGeneration;
		activeCtx = ctx;
		autoUpdateWasOn = autoUpdateEnabled(ctx);
		if (!timer) {
			// Poll the setting every minute so turning Auto-update on in /settings acts
			// right away; the feed itself is asked at most every 30 minutes.
			timer = setInterval(tick, 60_000);
			timer.unref?.();
		}
		if (autoUpdateWasOn) {
			void runAutoUpdate(ctx, generation);
			return;
		}
		const route = resolvePhiUpdateRoute();
		void route.checkForUpdate().then((update) => {
			if (!update || generation !== sessionGeneration) return;
			showUpdateNotice(ctx, update, route);
		});
	});

	pi.on("session_shutdown", (_event, ctx) => {
		sessionGeneration++;
		activeCtx = undefined;
		if (timer) {
			clearInterval(timer);
			timer = undefined;
		}
		if (updateNoticeKey) ctx.ui.setStatus(updateNoticeKey, undefined);
	});

	pi.registerCommand("upgrade", {
		description: "Install the latest phi release from the Forca feed, or through Homebrew",
		acceptsArgs: false,
		handler: async (_args, ctx) => {
			let result: PhiUpgradeResult;
			try {
				result = await upgradePhi({
					onProgress: (progress) => ctx.ui.notify(describePhiUpgradeProgress(progress), "info"),
				});
			} catch (error) {
				ctx.ui.notify(`phi upgrade failed: ${errorMessage(error)}`, "error");
				return;
			}
			if ((result.status === "updated" || result.status === "switched") && updateNoticeKey) {
				ctx.ui.setStatus(updateNoticeKey, undefined);
			}
			const { level, lines, problems = [] } = describePhiUpgrade(result);
			ctx.ui.notify([...lines, ...problems].join("\n"), level);
		},
	});
}
