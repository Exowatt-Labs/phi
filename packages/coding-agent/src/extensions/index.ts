import type { InlineExtension } from "../core/extensions/types.ts";
import hubExtension from "./hub/index.ts";
import llamaExtension from "./llama/index.ts";
import loopExtension from "./loop/index.ts";
import subagentsExtension from "./subagents/index.ts";
import updaterExtension from "./updater/index.ts";

export const builtInExtensions: InlineExtension[] = [
	{ name: "llama.cpp", factory: llamaExtension, hidden: true },
	{ name: "hub", factory: hubExtension, hidden: true },
	{ name: "subagents", factory: subagentsExtension, hidden: true },
	{ name: "loop", factory: loopExtension, hidden: true },
	{ name: "updater", factory: updaterExtension, hidden: true },
];
