import type { InlineExtension } from "../core/extensions/types.ts";
import hubExtension from "./hub/index.ts";
import llamaExtension from "./llama/index.ts";

export const builtInExtensions: InlineExtension[] = [
	{ name: "llama.cpp", factory: llamaExtension, hidden: true },
	{ name: "hub", factory: hubExtension, hidden: true },
];
