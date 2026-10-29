import type { InlineExtension } from "../core/extensions/types.ts";
import agentMailExtension from "./agent-mail/index.ts";
import contextBudgetExtension from "./context-budget/index.ts";
import feadsAgentExtension from "./feads-agent/index.ts";
import hubExtension from "./hub/index.ts";
import llamaExtension from "./llama/index.ts";
import loopExtension from "./loop/index.ts";
import mcpExtension from "./mcp/index.ts";
import memoryExtension from "./memory/index.ts";
import phiRouterAutoExtension from "./phi-router-auto.ts";
import remoteExtension from "./remote/index.ts";
import stallGuardExtension from "./stall-guard/index.ts";
import subagentsExtension from "./subagents/index.ts";
import superviewFeedExtension from "./superview-feed.ts";
import updaterExtension from "./updater/index.ts";
import workspaceStateExtension from "./workspace-state/index.ts";

export const builtInExtensions: InlineExtension[] = [
	{ name: "feads-agent", factory: feadsAgentExtension, hidden: true },
	{ name: "llama.cpp", factory: llamaExtension, hidden: true },
	{ name: "mcp", factory: mcpExtension, hidden: true },
	{ name: "hub", factory: hubExtension, hidden: true },
	{ name: "subagents", factory: subagentsExtension, hidden: true },
	{ name: "agent-mail", factory: agentMailExtension, hidden: true },
	{ name: "stall-guard", factory: stallGuardExtension, hidden: true },
	{ name: "context-budget", factory: contextBudgetExtension, hidden: true },
	// Before superview-feed: handlers for one event run in registration order, so the emitter
	// has published the settle record by the time the feed builds its payload from it.
	{ name: "workspace-state", factory: workspaceStateExtension, hidden: true },
	{ name: "superview-feed", factory: superviewFeedExtension, hidden: true },
	// After the extensions above: a message_end replacement they make is what phi remote shows.
	{ name: "remote", factory: remoteExtension, hidden: true },
	{ name: "loop", factory: loopExtension, hidden: true },
	{ name: "updater", factory: updaterExtension, hidden: true },
	{ name: "memory", factory: memoryExtension, hidden: true },
	{ name: "phi-router-auto", factory: phiRouterAutoExtension, hidden: true },
];
