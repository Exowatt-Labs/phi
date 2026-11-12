/**
 * Built-in `telemetry` extension: OTLP traces, metrics, and logs for every phi session.
 *
 * Ported from the out-of-tree `phi-otel` extension (hub bundle `exowatt/phi-otel`,
 * `~/.pi/agent/extensions/phi-otel`) so one source of truth ships in the binary. Fixed on the way:
 * - `enduser.id` is the canonical user email from `core/attribution.ts`, not the cwd's git email;
 * - `phi.surface` is `p3` / `rpc` / `forca` / `tui` / `print`, not TTY-or-`print`;
 * - repo, branch, P3 project and thread, agent kind, session and root session are attributes.
 *
 * On by default, inert without `OTEL_EXPORTER_OTLP_ENDPOINT`, off with `PHI_OTEL=0`. Prompt and
 * tool content are exported only with `PHI_OTEL_LOG_*=1`. The old extension is never loaded next
 * to this one (`isLegacyPhiOtelExtensionPath` in `core/resource-loader.ts`), so nothing is
 * exported twice.
 */

import { randomUUID } from "node:crypto";
import { VERSION } from "../../config.ts";
import { getStaticAttribution } from "../../core/attribution.ts";
import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { createRedactor, parseOtelConfig, resourceAttributes } from "./config.ts";
import { registerEventMapping } from "./mapping.ts";
import { createOtlpSink } from "./otlp.ts";
import type { TelemetrySink } from "./types.ts";

/** Instrumentation scope; matches the old extension so existing queries keep matching. */
export const TELEMETRY_SCOPE_NAME = "phi-otel";

/** One sink per process: `/reload` re-runs this factory, and a second sink would double-export. */
let processSink: TelemetrySink | undefined;

function createProcessSink(config: ReturnType<typeof parseOtelConfig>, endpoint: string): TelemetrySink {
	const instanceId = randomUUID();
	const sink = createOtlpSink({
		endpoint,
		headers: config.headers,
		// Re-read per export (cached after the first): main.ts may settle the app mode after
		// extensions load (piped stdin turns an interactive launch into a print run).
		resource: () => {
			try {
				return resourceAttributes(getStaticAttribution(), {
					serviceName: config.serviceName,
					instanceId,
					env: process.env,
				});
			} catch {
				return { "service.name": config.serviceName, "service.instance.id": instanceId };
			}
		},
		scopeName: TELEMETRY_SCOPE_NAME,
		scopeVersion: VERSION,
		metricIntervalMs: config.metricIntervalMs,
	});
	// `phi -p` can end without session_shutdown; an unflushed delta batch is data no later
	// export recovers.
	process.once("beforeExit", () => {
		void sink.shutdown().catch(() => undefined);
	});
	return sink;
}

export default function telemetryExtension(pi: ExtensionAPI): void {
	const config = parseOtelConfig(process.env);
	if (!config.enabled || !config.endpoint) return;
	let sink: TelemetrySink;
	try {
		processSink ??= createProcessSink(config, config.endpoint);
		sink = processSink;
	} catch {
		return;
	}
	registerEventMapping({ pi, sink, redactor: createRedactor(config) });
	// Flush, not shut down, at session end: an RPC host or `/new` starts another session in the
	// same process, and the sink keeps serving it.
	pi.on("session_shutdown", async () => {
		try {
			await sink.flush();
		} catch {
			// never fatal
		}
	});
}
