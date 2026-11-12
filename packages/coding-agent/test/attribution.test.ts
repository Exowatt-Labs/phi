import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	attributionChildEnv,
	buildGatewayAttributionHeaders,
	buildStaticAttribution,
	cleanAttributionValue,
	GATEWAY_SESSION_HEADER,
	GATEWAY_SPEND_LOGS_METADATA_HEADER,
	GATEWAY_TAGS_HEADER,
	getAttributionContext,
	parseGitConfigScopes,
	repoFromRemoteUrl,
	resetAttributionForTests,
	resolveAttributionClient,
	resolveAttributionUser,
	setAttributionSessionSource,
	withGatewayAttribution,
} from "../src/core/attribution.ts";

const GATEWAY = "https://llm.dev.exowatt.com";

afterEach(() => {
	vi.unstubAllEnvs();
	resetAttributionForTests();
});

describe("repoFromRemoteUrl", () => {
	it("reduces every remote shape to owner/name and never leaks hosts or credentials", () => {
		expect(repoFromRemoteUrl("git@github.com:Exowatt-Labs/phi.git")).toBe("Exowatt-Labs/phi");
		expect(repoFromRemoteUrl("https://github.com/Exowatt-Labs/phi.git")).toBe("Exowatt-Labs/phi");
		expect(repoFromRemoteUrl("https://x-access-token:ghs_SECRET@github.com/Exowatt-Labs/phi")).toBe(
			"Exowatt-Labs/phi",
		);
		expect(repoFromRemoteUrl("ssh://git@github.com/Exowatt-Labs/phi.git/")).toBe("Exowatt-Labs/phi");
		expect(repoFromRemoteUrl("/home/someone/private/repos/thing.git")).toBe("repos/thing");
		expect(repoFromRemoteUrl(undefined)).toBeUndefined();
		expect(repoFromRemoteUrl("")).toBeUndefined();
	});
});

describe("parseGitConfigScopes", () => {
	it("reads origin and the email of every scope in precedence order", () => {
		const parsed = parseGitConfigScopes(
			"global\tuser.email timjchild@gmail.com\nlocal\tremote.origin.url git@github.com:Exowatt-Labs/phi.git\nlocal\tuser.email tim@personal.dev\n",
		);
		expect(parsed.originUrl).toBe("git@github.com:Exowatt-Labs/phi.git");
		expect(parsed.emails).toEqual([
			{ scope: "global", email: "timjchild@gmail.com" },
			{ scope: "local", email: "tim@personal.dev" },
		]);
	});
});

describe("resolveAttributionClient (surface matrix)", () => {
	const cases: Array<[string, Record<string, string>, Parameters<typeof resolveAttributionClient>[1], string]> = [
		["P3 RPC session", { PHI_CLIENT: "p3" }, "rpc", "p3"],
		["plain RPC host", {}, "rpc", "rpc"],
		["interactive TUI", {}, "interactive", "tui"],
		["phi -p", {}, "print", "print"],
		["json mode", {}, "json", "print"],
		["Forca runner", { FORCA_WORKTREE: "/w" }, "interactive", "forca"],
		["Orca terminal", { TERM_PROGRAM: "Orca" }, "interactive", "forca"],
		["explicit client wins over Forca", { PHI_CLIENT: "P3", FORCA_RUNNER: "x" }, "interactive", "p3"],
		["subagent inherits the parent's client", { PHI_CLIENT: "p3", PI_SUBAGENT_ID: "r1" }, "json", "p3"],
		["invalid PHI_CLIENT is ignored", { PHI_CLIENT: "bad value!" }, "rpc", "rpc"],
		["unknown mode", {}, undefined, "print"],
	];
	for (const [name, env, mode, expected] of cases) {
		it(name, () => {
			expect(resolveAttributionClient(env, mode)).toBe(expected);
		});
	}
});

describe("resolveAttributionUser (identity order)", () => {
	const git = (...emails: string[]) => ({ emails: emails.map((email, i) => ({ scope: `s${i}`, email })) });

	it("PHI_USER_EMAIL wins over everything", () => {
		expect(
			resolveAttributionUser({
				env: { PHI_USER_EMAIL: "Tim@Exowatt.com", PHI_OTEL_USER: "x" },
				hubEmail: "a@exowatt.com",
				git: git("b@exowatt.com"),
			}),
		).toBe("tim@exowatt.com");
	});
	it("the legacy PHI_OTEL_USER override still works", () => {
		expect(resolveAttributionUser({ env: { PHI_OTEL_USER: "ops@exowatt.com" }, git: git("x@gmail.com") })).toBe(
			"ops@exowatt.com",
		);
	});
	it("the hub login's @exowatt.com email beats a personal git email", () => {
		expect(resolveAttributionUser({ env: {}, hubEmail: "tchild@exowatt.com", git: git("timjchild@gmail.com") })).toBe(
			"tchild@exowatt.com",
		);
	});
	it("a non-exowatt hub email is not preferred", () => {
		expect(resolveAttributionUser({ env: {}, hubEmail: "me@gmail.com", git: git("me@exowatt.com") })).toBe(
			"me@exowatt.com",
		);
	});
	it("an @exowatt.com git email from any scope beats a repo-local personal email", () => {
		expect(resolveAttributionUser({ env: {}, git: git("tchild@exowatt.com", "timjchild@gmail.com") })).toBe(
			"tchild@exowatt.com",
		);
	});
	it("falls back to the effective git email, then $USER", () => {
		expect(resolveAttributionUser({ env: { USER: "tchild" }, git: git("a@x.org", "b@y.org") })).toBe("b@y.org");
		expect(resolveAttributionUser({ env: { USER: "tchild" }, git: git() })).toBe("tchild");
		expect(resolveAttributionUser({ env: {} })).toBeUndefined();
	});
});

describe("buildStaticAttribution", () => {
	it("resolves a linked worktree to its parent repo and records P3 and subagent fields", () => {
		const attribution = buildStaticAttribution({
			env: {
				P3_PROJECT_ID: "proj-1",
				P3_THREAD_ID: "thread-9",
				PI_SUBAGENT_ID: "run-2",
				PI_SUBAGENT_NAME: "verifier",
				PHI_ROOT_SESSION_ID: "root-1",
				PHI_CLIENT: "p3",
			},
			cwd: "/home/u/github/workspaces/dev-tools/phi-wt",
			appMode: "json",
			git: {
				originUrl: undefined,
				branch: "feat/x",
				commonGitDir: "/home/u/github/phi/.git",
				emails: [{ scope: "global", email: "u@exowatt.com" }],
			},
			host: "devbox",
		});
		expect(attribution).toMatchObject({
			repo: "phi",
			branch: "feat/x",
			project: "proj-1",
			p3Thread: "thread-9",
			agent: "subagent",
			subagentName: "verifier",
			client: "p3",
			host: "devbox",
			user: "u@exowatt.com",
			inheritedRootSession: "root-1",
		});
	});

	it("is a main agent without subagent env, ignores an inherited root, and drops a detached HEAD", () => {
		const attribution = buildStaticAttribution({
			env: { PHI_ROOT_SESSION_ID: "stale" },
			cwd: "/tmp/scratch dir",
			appMode: "interactive",
			git: { emails: [], branch: "HEAD" },
		});
		expect(attribution.agent).toBe("main");
		expect(attribution.subagentName).toBeUndefined();
		expect(attribution.inheritedRootSession).toBeUndefined();
		expect(attribution.branch).toBeUndefined();
		expect(attribution.repo).toBe("scratchdir");
		expect(attribution.client).toBe("tui");
	});

	it("strips control and non-ASCII characters and caps length", () => {
		expect(cleanAttributionValue("  a\u0000b\u00e9c  ")).toBe("abc");
		expect(cleanAttributionValue("x".repeat(500))?.length).toBe(128);
		expect(cleanAttributionValue("\u0007")).toBeUndefined();
	});
});

describe("gateway headers", () => {
	const context = {
		repo: "Exowatt-Labs/phi",
		branch: "feat/spend attribution",
		project: "proj 1",
		p3Thread: "thread-9",
		agent: "subagent" as const,
		subagentName: "verifier",
		client: "p3",
		host: "devbox",
		user: "u@exowatt.com",
		phiVersion: "1.4.0-exo.28",
		session: "child-session",
		rootSession: "root-session",
	};

	it("sets the session, low-cardinality tags, and the full spend-logs metadata", () => {
		const headers = buildGatewayAttributionHeaders(context);
		expect(headers[GATEWAY_SESSION_HEADER]).toBe("child-session");
		expect(headers[GATEWAY_TAGS_HEADER]).toBe("repo:Exowatt-Labs/phi,client:p3,agent:subagent,project:proj_1");
		expect(JSON.parse(headers[GATEWAY_SPEND_LOGS_METADATA_HEADER])).toEqual({
			phi_attribution: 1,
			repo: "Exowatt-Labs/phi",
			branch: "feat/spend attribution",
			project: "proj 1",
			p3_thread: "thread-9",
			session: "child-session",
			root_session: "root-session",
			agent: "subagent",
			subagent_name: "verifier",
			client: "p3",
			host: "devbox",
			user: "u@exowatt.com",
			phi_version: "1.4.0-exo.28",
		});
		for (const value of Object.values(headers)) expect(value).toMatch(/^[\x20-\x7e]*$/u);
	});

	it("omits absent fields instead of sending empty values", () => {
		const headers = buildGatewayAttributionHeaders({ agent: "main", client: "tui", phiVersion: "v" });
		expect(headers[GATEWAY_SESSION_HEADER]).toBeUndefined();
		expect(headers[GATEWAY_TAGS_HEADER]).toBe("client:tui,agent:main");
		expect(Object.keys(JSON.parse(headers[GATEWAY_SPEND_LOGS_METADATA_HEADER])).sort()).toEqual([
			"agent",
			"client",
			"phi_attribution",
			"phi_version",
		]);
	});

	it("labels only requests to the Exowatt gateway", () => {
		const base = { authorization: "Bearer k" };
		for (const url of [
			"https://api.anthropic.com",
			"https://api.openai.com/v1",
			"http://127.0.0.1:8080/v1",
			"https://llm.dev.exowatt.com.evil.example",
			"not a url",
			undefined,
		]) {
			expect(withGatewayAttribution(base, url, "s1", {})).toBe(base);
		}
		const labelled = withGatewayAttribution(base, `${GATEWAY}/v1`, "s1", {});
		expect(labelled?.[GATEWAY_SESSION_HEADER]).toBe("s1");
		expect(labelled?.[GATEWAY_TAGS_HEADER]).toContain("agent:");
		expect(labelled?.authorization).toBe("Bearer k");
		expect(withGatewayAttribution(undefined, GATEWAY, "s1", {})?.[GATEWAY_SESSION_HEADER]).toBe("s1");
	});

	it("keeps caller-set values, case-insensitively", () => {
		const labelled = withGatewayAttribution({ "X-LiteLLM-Session-Id": "mine" }, GATEWAY, "s1", {});
		expect(labelled?.["X-LiteLLM-Session-Id"]).toBe("mine");
		expect(labelled?.[GATEWAY_SESSION_HEADER]).toBeUndefined();
	});

	it("PHI_GATEWAY_ATTRIBUTION=0 turns labelling off", () => {
		const base = {};
		expect(withGatewayAttribution(base, GATEWAY, "s1", { PHI_GATEWAY_ATTRIBUTION: "0" })).toBe(base);
	});
});

describe("process context", () => {
	it("passes the root session and the client to subagent children", () => {
		vi.stubEnv("PI_SUBAGENT_ID", "");
		vi.stubEnv("PHI_CLIENT", "p3");
		expect(attributionChildEnv("parent-session")).toEqual({
			PHI_CLIENT: "p3",
			PHI_ROOT_SESSION_ID: "parent-session",
		});
	});

	it("a subagent passes on its inherited root, not its own session", () => {
		vi.stubEnv("PI_SUBAGENT_ID", "run-1");
		vi.stubEnv("PHI_ROOT_SESSION_ID", "root-1");
		vi.stubEnv("PHI_CLIENT", "p3");
		expect(attributionChildEnv("child-session").PHI_ROOT_SESSION_ID).toBe("root-1");
		expect(getAttributionContext("child-session")).toMatchObject({
			session: "child-session",
			rootSession: "root-1",
			agent: "subagent",
		});
	});

	it("uses the per-request session over the process session source", () => {
		expect(getAttributionContext("explicit").session).toBe("explicit");
	});
});

describe("per-cwd attribution", () => {
	it("labels a session serving another checkout with that checkout, not the process cwd", () => {
		const other = join(tmpdir(), `attr-cwd-${Date.now()}`);
		mkdirSync(other, { recursive: true });
		try {
			execFileSync("git", ["init", "-q", "-b", "side-branch"], { cwd: other });
			execFileSync("git", ["remote", "add", "origin", "git@github.com:Exowatt-Labs/other-repo.git"], { cwd: other });
			setAttributionSessionSource(() => ({ sessionId: "s-other", cwd: other }));
			const context = getAttributionContext();
			expect(context.repo).toBe("Exowatt-Labs/other-repo");
			expect(context.branch).toBe("side-branch");
			expect(context.session).toBe("s-other");
			// An explicit cwd wins over the session source.
			expect(getAttributionContext("s", process.cwd()).repo).not.toBe("Exowatt-Labs/other-repo");
		} finally {
			rmSync(other, { recursive: true, force: true });
		}
	});
});
