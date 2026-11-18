/**
 * Pure helpers for moving a session to another computer (`session.transfer`): `db device` parsing,
 * the ssh probe script and its verdict, `db sync --plain` outcome lines, ssh failures and
 * `devbox doctor` output in plain words. Ported from the transfer-to-devbox phi extension
 * (Exowatt-Labs/devbox integrations/phi/transfer-to-devbox: lib.ts, diagnose.ts). No I/O.
 */

/** `db sync --plain` with per-machine outcome lines and `db device --json` (Devbox 0.6.8+). */
export const MIN_DB_VERSION: readonly number[] = [0, 6, 8];

export interface DbDevice {
	device: string;
	host: string;
	port: number;
	profileId: string;
	username: string;
	isDefault: boolean;
}

export interface RemoteProbe {
	home?: string;
	/** Absolute remote path of the session transcript, when found. */
	path?: string;
	size?: number;
	sha?: string;
	/** Remote folder for the session (same path, else same `$HOME`-relative path). */
	cwd?: string;
	/** `hostname` of the remote machine. */
	hostname?: string;
	/** The remote hub's id, when it has run a phi remote hub. */
	hubId?: string;
}

export type CopyState = "match" | "missing" | "behind" | "ahead" | "diverged";

export function parseDbVersion(output: string): number[] | undefined {
	const match = /(?:devbox|db)\s+v?(\d+)\.(\d+)\.(\d+)/u.exec(output);
	if (match === null) return undefined;
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function versionAtLeast(version: readonly number[], minimum: readonly number[]): boolean {
	for (let i = 0; i < minimum.length; i++) {
		const have = version[i] ?? 0;
		const need = minimum[i] ?? 0;
		if (have !== need) return have > need;
	}
	return true;
}

/** POSIX single-quote unless the word is plainly safe. */
export function shellQuote(value: string): string {
	if (value.length > 0 && /^[\w./:=@%+,-]+$/u.test(value)) return value;
	return `'${value.replaceAll("'", "'\\''")}'`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** First JSON object in a command's stdout (db may print a banner first). */
export function safeJson(text: string): unknown {
	const start = text.indexOf("{");
	if (start < 0) return undefined;
	try {
		return JSON.parse(text.slice(start));
	} catch {
		return undefined;
	}
}

/** `db device --json` -> usable devices (label-only profiles without a device alias are skipped). */
export function parseDevices(json: unknown): { devices: DbDevice[]; defaultDevice?: string } {
	const result = isRecord(json) && isRecord(json.result) ? json.result : undefined;
	const raw = result !== undefined && Array.isArray(result.devices) ? result.devices : [];
	const devices: DbDevice[] = [];
	for (const entry of raw) {
		if (!isRecord(entry) || typeof entry.device !== "string" || typeof entry.host !== "string") continue;
		if (!entry.device || !entry.host) continue;
		devices.push({
			device: entry.device,
			host: entry.host,
			port: typeof entry.port === "number" ? entry.port : 22,
			profileId: typeof entry.profileId === "string" ? entry.profileId : entry.device,
			username: typeof entry.username === "string" ? entry.username : "",
			isDefault: entry.default === true,
		});
	}
	const defaultDevice =
		result !== undefined && typeof result.defaultDevice === "string" ? result.defaultDevice : undefined;
	return defaultDevice === undefined ? { devices } : { devices, defaultDevice };
}

/** Phone label of a device: "Devbox" for the AWS devboxes, "Mac mini" for a `macmini` alias, else the alias. */
export function deviceLabel(device: DbDevice): string {
	if (device.host === "devbox") return "Devbox";
	if (device.host === "devbox-extra") return "Devbox (extra)";
	if (/^mac-?mini$/iu.test(device.device)) return "Mac mini";
	return device.device;
}

export function homeRelative(path: string, home: string): string | undefined {
	const prefix = home.endsWith("/") ? home : `${home}/`;
	return path.startsWith(prefix) && path.length > prefix.length ? path.slice(prefix.length) : undefined;
}

/**
 * One ssh round trip: where the transcript landed (same absolute path, else the same
 * `$HOME`-relative path), its size + sha256, where the session's folder is, the machine's
 * hostname and its hub id. Prints key=value lines; never fails on a missing file.
 */
export function buildProbeScript(input: {
	sessionFile: string;
	sessionRel?: string;
	cwd: string;
	cwdRel?: string;
}): string {
	return [
		`F=${shellQuote(input.sessionFile)}`,
		`FR=${shellQuote(input.sessionRel ?? "")}`,
		`C=${shellQuote(input.cwd)}`,
		`CR=${shellQuote(input.cwdRel ?? "")}`,
		'echo "home=$HOME"',
		'echo "hostname=$(hostname 2>/dev/null)"',
		'H="$HOME/.pi/agent/remote/hub-id"',
		'if [ -f "$H" ]; then echo "hub=$(head -c 100 "$H" | tr -d " \\n")"; fi',
		"P=",
		'if [ -f "$F" ]; then P="$F"; elif [ -n "$FR" ] && [ -f "$HOME/$FR" ]; then P="$HOME/$FR"; fi',
		'if [ -n "$P" ]; then',
		'  echo "path=$P"',
		'  echo "size=$(wc -c < "$P" | tr -d " ")"',
		'  if command -v sha256sum >/dev/null 2>&1; then S=$(sha256sum "$P"); else S=$(shasum -a 256 "$P"); fi',
		// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
		'  echo "sha=${S%% *}"',
		"fi",
		'if [ -d "$C" ]; then echo "cwd=$C"; elif [ -n "$CR" ] && [ -d "$HOME/$CR" ]; then echo "cwd=$HOME/$CR"; else echo "cwd="; fi',
	].join("\n");
}

export function parseProbe(stdout: string): RemoteProbe {
	const probe: RemoteProbe = {};
	for (const line of stdout.split("\n")) {
		const eq = line.indexOf("=");
		if (eq <= 0) continue;
		const key = line.slice(0, eq).trim();
		const value = line.slice(eq + 1).trim();
		switch (key) {
			case "home":
				if (value) probe.home = value;
				break;
			case "hostname":
				if (value) probe.hostname = value;
				break;
			case "hub":
				if (/^[\w-]{1,100}$/u.test(value)) probe.hubId = value;
				break;
			case "path":
				if (value) probe.path = value;
				break;
			case "size":
				if (/^\d+$/u.test(value)) probe.size = Number(value);
				break;
			case "sha":
				if (/^[0-9a-f]{64}$/u.test(value)) probe.sha = value;
				break;
			case "cwd":
				if (value) probe.cwd = value;
				break;
			default:
				break;
		}
	}
	return probe;
}

export function compareCopies(local: { size: number; sha: string }, remote: RemoteProbe): CopyState {
	if (remote.path === undefined || remote.size === undefined || remote.sha === undefined) return "missing";
	if (remote.sha === local.sha && remote.size === local.size) return "match";
	if (remote.size < local.size) return "behind";
	if (remote.size > local.size) return "ahead";
	return "diverged";
}

// ---------------------------------------------------------------------------------------------
// Reachability (diagnose.ts)
// ---------------------------------------------------------------------------------------------

export interface SyncVerdict {
	state: "synced" | "skipped" | "failed" | "unknown";
	detail: string;
}

/** Strip the `<ISO timestamp>  ` prefix of a `db sync --plain` line. */
export function plainSyncLine(line: string): string {
	return line.trim().replace(/^\d{4}-\d\d-\d\dT\S+Z\s+/u, "");
}

/**
 * The device's own outcome line in `db sync --plain` output (`<ts>  aws  synced in 0:42 ...`,
 * `... skipped: unreachable (...)`, `... failed after 0:42: ...`). db exits 0 on a skip, so this is
 * the only way to see that the device was not synced. `unknown`: no such line (nothing to sync).
 */
export function syncVerdict(output: string, device: string): SyncVerdict {
	const name = device.replaceAll(/[$()*+.?[\\\]^{|}]/gu, String.raw`\$&`);
	const outcome = new RegExp(String.raw`^${name}\s+(synced|skipped|failed)\b:?\s*(.*)$`, "u");
	let verdict: SyncVerdict = { state: "unknown", detail: "" };
	for (const line of output.split("\n")) {
		const match = outcome.exec(plainSyncLine(line));
		const state = match?.[1];
		if (state === "synced" || state === "skipped" || state === "failed") {
			verdict = { state, detail: match?.[2]?.trim() ?? "" };
		}
	}
	return verdict;
}

export interface SshFailure {
	code: number | null;
	stderr: string;
	timedOut: boolean;
}
export type SshFailureKind = "connection" | "auth" | "hostkey" | "other";

const PROXY_LINE = /^devbox:\s+/u;
const PROXY_HINT = /Tailscale is off|devbox doctor/u;
const CONNECTION_ERROR =
	/timed out|connection refused|connection reset|connection closed|UNKNOWN port 65535|no route to host|network is unreachable|banner exchange|kex_exchange_identification|could not resolve hostname/iu;

/** ssh's own stderr lines (the `devbox proxy` ProxyCommand prints `devbox: ...` lines there too). */
function sshLines(stderr: string): string[] {
	return stderr
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !PROXY_LINE.test(line) && !line.startsWith("Warning: Permanently added"));
}

/** Only `connection` is worth retrying / healing; a refused key or a changed host key is not. */
export function classifySshFailure(failure: SshFailure): SshFailureKind {
	const text = sshLines(failure.stderr).join("\n");
	if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/iu.test(text)) return "hostkey";
	if (/Permission denied/iu.test(text)) return "auth";
	if (failure.timedOut || (failure.code === 255 && CONNECTION_ERROR.test(text))) return "connection";
	return "other";
}

/** Last `devbox: ...` proxy line, preferring a hint (it explains a failure best). */
export function lastProxyLine(stderr: string): string | undefined {
	const lines = stderr
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => PROXY_LINE.test(line));
	const line = lines.findLast((candidate) => PROXY_HINT.test(candidate)) ?? lines.at(-1);
	return line?.replace(/\.\.\.$/u, "");
}

export function isAwsDevboxHost(host: string): boolean {
	return host === "devbox" || host === "devbox-extra";
}

export function devboxBoxArgs(host: string): string[] {
	return host === "devbox-extra" ? ["--box", "extra"] : [];
}

function devboxCommand(host: string, command: string): string {
	return ["devbox", ...devboxBoxArgs(host), command].join(" ");
}

/** A failed ssh run in plain words, never ssh's bare `Connection to UNKNOWN port 65535 timed out`. */
export function sshFailureText(failure: SshFailure, host: string): string {
	const aws = isAwsDevboxHost(host);
	const last =
		sshLines(failure.stderr)
			.at(-1)
			?.replace(/^ssh:\s*/u, "") ?? `exit ${String(failure.code)}`;
	let text: string;
	switch (classifySshFailure(failure)) {
		case "hostkey":
			text = aws
				? `the devbox host key changed; run ${devboxCommand(host, "reset-hostkey")}`
				: `the host key of ${host} changed (see ~/.ssh/known_hosts)`;
			break;
		case "auth":
			text = aws
				? `ssh key not accepted; run ${devboxCommand(host, "key")}, then ${devboxCommand(host, "restart")}`
				: `ssh key not accepted by ${host}`;
			break;
		case "connection":
			if (failure.timedOut) text = `ssh to ${host} did not finish in time`;
			else if (/UNKNOWN port 65535/u.test(last) && /timed out/iu.test(last)) {
				text = `ssh to ${host} timed out before the box answered (through the devbox proxy)`;
			} else text = `ssh to ${host} failed: ${last}`;
			break;
		default:
			text = `ssh to ${host} failed: ${last}`;
			break;
	}
	const proxy = lastProxyLine(failure.stderr);
	return proxy === undefined ? text : `${text} (${proxy})`;
}

/** `devbox help` of the AWS devboxes CLI (not Devbox `db`) that lists `doctor` (CLI 13+). */
export function doctorSupported(help: string): boolean {
	return /\bdoctor\b/u.test(help) && /devbox proxy/u.test(help);
}

export interface DoctorCheck {
	level: "ok" | "warn" | "FAIL";
	check: string;
	detail: string;
	fix?: string;
}

/** `ok    <check>: <detail>` / `warn  ...` / `FAIL  ...` lines, each problem followed by `      fix: <action>`. */
export function parseDoctor(output: string): DoctorCheck[] {
	const checks: DoctorCheck[] = [];
	for (const line of output.split("\n")) {
		const fix = /^\s+fix:\s*(.+)$/u.exec(line);
		const last = checks.at(-1);
		if (fix !== null) {
			if (last !== undefined && last.fix === undefined) last.fix = fix[1]?.trim();
			continue;
		}
		const match = /^(ok|warn|FAIL)\s+([^:]+?):\s*(.*)$/u.exec(line.trimEnd());
		if (match?.[1] === "ok" || match?.[1] === "warn" || match?.[1] === "FAIL") {
			checks.push({ level: match[1], check: match[2] ?? "", detail: (match[3] ?? "").trim() });
		}
	}
	return checks;
}

/** doctor's plain-language `verdict: <sentence>` line, when it printed one. */
export function parseVerdict(output: string): string | undefined {
	return /^verdict:\s*(.+)$/mu.exec(output)?.[1]?.trim();
}

/** Final message when the device stays unreachable: doctor's verdict, else its first problem and fix, else what to run. */
export function unreachableMessage(input: {
	device: string;
	host: string;
	reason: string;
	doctor?: DoctorCheck[];
	verdict?: string;
}): string {
	const what = isAwsDevboxHost(input.host) ? "the devbox" : input.device;
	if (input.verdict !== undefined && input.verdict !== "") return `Can't reach ${what}: ${input.verdict}`;
	const problem =
		input.doctor?.find((check) => check.level === "FAIL") ?? input.doctor?.find((check) => check.level === "warn");
	if (problem !== undefined) {
		const fix = problem.fix === undefined ? "" : ` Fix: ${problem.fix}`;
		return `Can't reach ${what} (${problem.check}): ${problem.detail.replace(/\.$/u, "")}.${fix}`;
	}
	if (input.doctor !== undefined) {
		return `${capitalize(what)} did not answer (${input.reason}); devbox doctor found nothing to fix. Try again in a minute.`;
	}
	if (isAwsDevboxHost(input.host)) {
		return `The devbox did not answer (${input.reason}). Try: devbox update && ${devboxCommand(input.host, "doctor")}`;
	}
	return `${input.device} did not answer (${input.reason}).`;
}

function capitalize(text: string): string {
	return text.charAt(0).toUpperCase() + text.slice(1);
}

/** `db sync --plain` progress line -> 0..100 when it carries a percentage. */
export function syncLinePercent(line: string): number | undefined {
	const match = /\b(\d{1,3}(?:\.\d+)?)\s?%/u.exec(line);
	if (!match) return undefined;
	const value = Math.round(Number(match[1]));
	return value >= 0 && value <= 100 ? value : undefined;
}
