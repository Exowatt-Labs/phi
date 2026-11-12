/**
 * Internal contract of the built-in `telemetry` extension (ported from the out-of-tree
 * `phi-otel` extension, hub bundle `exowatt/phi-otel`). The mapping layer emits into a
 * `TelemetrySink`; only `otlp.ts` knows the wire format.
 */

/** Flat attribute bag. `undefined` values are dropped by the sink. */
export type Attributes = Record<string, string | number | boolean | undefined>;

export type LogSeverity = "info" | "warn" | "error";

export interface OtelConfig {
	/** false only when PHI_OTEL=0. */
	enabled: boolean;
	/** OTEL_EXPORTER_OTLP_ENDPOINT. Without it the extension is inert. */
	endpoint: string | undefined;
	/** Parsed OTEL_EXPORTER_OTLP_HEADERS ("k=v,k2=v2"). */
	headers: Record<string, string>;
	/** OTEL_SERVICE_NAME, default "phi". */
	serviceName: string;
	/** PHI_OTEL_LOG_PROMPTS=1 — capture prompt text. Off by default. */
	logPrompts: boolean;
	/** PHI_OTEL_LOG_TOOL_CONTENT=1 — capture tool result content. Off by default. */
	logToolContent: boolean;
	/** PHI_OTEL_LOG_TOOL_DETAILS=1 — capture tool args. Off by default. */
	logToolDetails: boolean;
	/** Metric export interval. */
	metricIntervalMs: number;
}

/** A started span the mapping layer holds until the matching end event. */
export interface SpanHandle {
	setAttributes(attrs: Attributes): void;
	addEvent(name: string, attrs?: Attributes): void;
	recordError(err: { name: string; message: string }): void;
	end(): void;
}

export interface TelemetrySink {
	startSpan(name: string, attrs: Attributes, opts?: { parent?: SpanHandle; startTime?: number }): SpanHandle;
	/** Add to a monotonic counter (exported as a delta sum). */
	counter(name: string, value: number, attrs?: Attributes): void;
	/** Record a value into a histogram (exported as a delta histogram). */
	histogram(name: string, value: number, attrs?: Attributes): void;
	/** Emit a log record, linked to `span` when given (Loki line -> Tempo trace). */
	log(body: string, attrs?: Attributes, severity?: LogSeverity, span?: SpanHandle): void;
	/** Export everything buffered now. */
	flush(): Promise<void>;
	/** Flush and stop timers. Safe to call more than once. */
	shutdown(): Promise<void>;
}

/** Content capture gate. Every getter returns undefined unless its opt-in flag is set. */
export interface Redactor {
	maybePrompt(text: string | undefined): string | undefined;
	maybeToolContent(text: string | undefined): string | undefined;
	maybeToolArgs(args: unknown): unknown;
}
