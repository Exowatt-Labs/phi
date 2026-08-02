/**
 * Exowatt fork hardening — outbound-network defaults.
 *
 * Upstream pi reaches pi.dev on its own initiative in three places: an install
 * telemetry ping, a startup version check, and a model-catalog refresh. None of
 * them is wanted on an internal fork that ships its own binaries and its own
 * model catalog, and each one leaks that an Exowatt machine is running phi.
 *
 * The policy here is to flip *defaults*, never to delete upstream code paths:
 * every switch below can be turned back on with an environment variable, so
 * this file stays a small, enumerable, merge-friendly delta. See
 * docs/fork/exowatt-delta.md.
 *
 * Env names follow the fork's convention — the derived `PHI_*` spelling is
 * preferred and the upstream `PI_*` spelling keeps working, because Forca and
 * existing docs set the `PI_*` names.
 */

type Env = Record<string, string | undefined>;

function firstSet(env: Env, names: readonly string[]): string | undefined {
	for (const name of names) {
		const value = env[name];
		if (value !== undefined && value !== "") return value;
	}
	return undefined;
}

function isTruthyFlag(value: string | undefined): boolean {
	if (!value) return false;
	const normalized = value.toLowerCase();
	return normalized === "1" || normalized === "true" || normalized === "yes";
}

/**
 * Should the startup version check call pi.dev?
 *
 * Upstream default is yes, gated only by `PI_SKIP_VERSION_CHECK`. Here the
 * default is no: phi is distributed as an internal binary, so an upstream
 * "you are out of date" notice is both a phone-home and wrong. Opt back in
 * with `PHI_ENABLE_VERSION_CHECK=1`.
 */
export function isVersionCheckEnabled(env: Env = process.env): boolean {
	// An explicit skip always wins, matching upstream's any-non-empty semantics.
	if (firstSet(env, ["PHI_SKIP_VERSION_CHECK", "PI_SKIP_VERSION_CHECK"]) !== undefined) {
		return false;
	}
	return isTruthyFlag(firstSet(env, ["PHI_ENABLE_VERSION_CHECK", "PI_ENABLE_VERSION_CHECK"]));
}

/**
 * Base URL for the remote model-catalog overlay, or `undefined` to run purely
 * off the built-in catalog.
 *
 * Upstream defaults this to `https://pi.dev`, which every provider then
 * refreshes against on an interval. Exowatt has no reason to pull a public
 * catalog, so the overlay is off unless a URL is configured — point it at an
 * internal catalog with `PHI_MODEL_CATALOG_URL`.
 */
export function getModelCatalogBaseUrl(env: Env = process.env): string | undefined {
	return firstSet(env, ["PHI_MODEL_CATALOG_URL", "PI_MODEL_CATALOG_URL"]);
}

/**
 * Is `/share` allowed to upload the session transcript off this machine?
 *
 * `/share` shells out to `gh gist create --public=false`. A secret gist is not
 * public, but it is still an unauthenticated URL on github.com holding a full
 * transcript of an internal session — including file contents and command
 * output. Off by default; set `PHI_ENABLE_SHARE=1` to allow it deliberately.
 */
export function isSessionShareEnabled(env: Env = process.env): boolean {
	return isTruthyFlag(firstSet(env, ["PHI_ENABLE_SHARE", "PI_ENABLE_SHARE"]));
}

/** Message shown when `/share` is blocked, so the refusal is self-explaining. */
export const SESSION_SHARE_DISABLED_MESSAGE =
	"/share is disabled on the Exowatt build: it uploads the full session transcript to a " +
	"GitHub gist outside Exowatt. Use /export to write the transcript locally. To override " +
	"deliberately for a session with nothing sensitive in it, set PHI_ENABLE_SHARE=1.";
