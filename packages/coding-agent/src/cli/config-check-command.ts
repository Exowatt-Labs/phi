/**
 * `phi config check [paths...]` — the CLI face of `core/config-check.ts`, like `nginx -t`.
 *
 * Runs before any settings manager, trust prompt or extension loading: checking config reads files
 * and executes nothing.
 */

import { APP_NAME, CONFIG_DIR_NAME, getAgentDir } from "../config.ts";
import {
	type ConfigCheckResult,
	checkConfig,
	checkConfigPaths,
	configCheckPassed,
	formatConfigCheck,
} from "../core/config-check.ts";

export const CONFIG_CHECK_USAGE = `${APP_NAME} config check [paths...] [--json] [--strict] [-q|--quiet] [--no-project]`;

/** Exit codes: the test passed, the test failed, or the command line was wrong. */
export const CONFIG_CHECK_EXIT = { ok: 0, failed: 1, usage: 2 } as const;

export interface ConfigCheckCommandOptions {
	cwd?: string;
	agentDir?: string;
	stdout?: (text: string) => void;
	stderr?: (text: string) => void;
	/** ANSI colors; default: stdout is a TTY and NO_COLOR is unset. */
	color?: boolean;
}

interface ParsedArgs {
	paths: string[];
	json: boolean;
	strict: boolean;
	quiet: boolean;
	noProject: boolean;
	help: boolean;
}

function parseArgs(args: string[]): ParsedArgs | { error: string } {
	const parsed: ParsedArgs = { paths: [], json: false, strict: false, quiet: false, noProject: false, help: false };
	let optionsEnded = false;
	for (const arg of args) {
		if (optionsEnded || !arg.startsWith("-") || arg === "-") {
			parsed.paths.push(arg);
			continue;
		}
		switch (arg) {
			case "--":
				optionsEnded = true;
				break;
			case "--json":
				parsed.json = true;
				break;
			case "--strict":
				parsed.strict = true;
				break;
			case "-q":
			case "--quiet":
				parsed.quiet = true;
				break;
			case "--no-project":
				parsed.noProject = true;
				break;
			case "-h":
			case "--help":
				parsed.help = true;
				break;
			default:
				return { error: `Unknown option ${arg} for "config check".` };
		}
	}
	return parsed;
}

export function getConfigCheckHelp(): string {
	return `Usage:
  ${CONFIG_CHECK_USAGE}

Check phi's configuration the way phi loads it, without starting phi (like nginx -t).
Reports what phi would complain about at startup: broken skills, prompt templates and
themes, settings.json, models.json, keybindings.json, mcp.json and hub bundle state.
Reads files only: installs nothing, runs no extension code, touches no network.

Without paths, checks everything phi would load in the current directory, including
packages and hub bundles linked in settings. With paths, checks just those files or
directories: a SKILL.md anywhere, a file inside a skill, a hub bundle or package root,
or ~/${CONFIG_DIR_NAME}/agent and ${CONFIG_DIR_NAME}/ themselves.

Options:
  --json         Print the result as JSON
  --strict       Fail on warnings too
  -q, --quiet    Print only findings and the verdict
  --no-project   Skip project config (${CONFIG_DIR_NAME}/ in the current directory)

Exit codes:
  0  test is successful (warnings allowed unless --strict)
  1  test failed
  2  usage error`;
}

function shouldUseColor(): boolean {
	return process.stdout.isTTY === true && !process.env.NO_COLOR;
}

/** Run `phi config check`; returns the exit code. `args` are the words after `config check`. */
export async function runConfigCheckCommand(args: string[], options: ConfigCheckCommandOptions = {}): Promise<number> {
	const stdout = options.stdout ?? ((text: string) => process.stdout.write(`${text}\n`));
	const stderr = options.stderr ?? ((text: string) => process.stderr.write(`${text}\n`));

	const parsed = parseArgs(args);
	if ("error" in parsed) {
		stderr(parsed.error);
		stderr(`Usage: ${CONFIG_CHECK_USAGE}`);
		return CONFIG_CHECK_EXIT.usage;
	}
	if (parsed.help) {
		stdout(getConfigCheckHelp());
		return CONFIG_CHECK_EXIT.ok;
	}

	const checkOptions = {
		cwd: options.cwd ?? process.cwd(),
		agentDir: options.agentDir ?? getAgentDir(),
		includeProject: !parsed.noProject,
	};
	let result: ConfigCheckResult;
	try {
		result =
			parsed.paths.length > 0 ? await checkConfigPaths(parsed.paths, checkOptions) : await checkConfig(checkOptions);
	} catch (error) {
		stderr(`${APP_NAME} config check: ${error instanceof Error ? error.message : String(error)}`);
		return CONFIG_CHECK_EXIT.failed;
	}

	if (parsed.json) {
		stdout(JSON.stringify(result, null, 2));
	} else {
		stdout(
			formatConfigCheck(result, {
				color: options.color ?? shouldUseColor(),
				summary: !parsed.quiet,
				strict: parsed.strict,
			}),
		);
	}
	return configCheckPassed(result, { strict: parsed.strict }) ? CONFIG_CHECK_EXIT.ok : CONFIG_CHECK_EXIT.failed;
}
