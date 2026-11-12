/**
 * Dependency-free OTLP/HTTP JSON exporter for traces, metrics, and logs.
 *
 * The out-of-tree phi-otel shipped a 317 KB esbuild bundle of ten `@opentelemetry/*` packages.
 * phi's telemetry needs only three POST bodies, so the built-in writes the OTLP JSON encoding
 * (https://opentelemetry.io/docs/specs/otlp/#json-protobuf-encoding) directly: no new
 * dependencies, no install-lock churn, and the binary stays the same size. The collector's
 * `otlp` HTTP receiver accepts `application/json` on the same `/v1/{signal}` paths.
 *
 * Metrics use DELTA temporality, as before: phi processes are short-lived and concurrent, and the
 * collector runs `deltatocumulative` (it exists for Claude Code's delta metrics). Each export
 * carries only the streams recorded since the previous one.
 *
 * Every method swallows its own errors and every network call has a timeout: telemetry must never
 * surface into or slow the agent.
 */

import { randomBytes } from "node:crypto";
import type { Attributes, LogSeverity, SpanHandle, TelemetrySink } from "./types.ts";

export interface OtlpSinkOptions {
	endpoint: string;
	headers: Record<string, string>;
	/** Resource attributes; a function is re-read per export, so a late app-mode change is reflected. */
	resource: Attributes | (() => Attributes);
	scopeName: string;
	scopeVersion: string;
	metricIntervalMs: number;
	/** Span/log batch interval. */
	batchIntervalMs?: number;
	fetchImpl?: typeof fetch;
	now?: () => number;
}

type AnyValue = { stringValue: string } | { intValue: string } | { doubleValue: number } | { boolValue: boolean };
interface KeyValue {
	key: string;
	value: AnyValue;
}

const MAX_QUEUE = 2048;
const BATCH_SIZE = 512;
const REQUEST_TIMEOUT_MS = 10_000;
/** The OpenTelemetry SDK's default explicit bucket boundaries, kept so dashboards see the same buckets. */
const HISTOGRAM_BOUNDS = [0, 5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 7500, 10000];

function toValue(value: string | number | boolean): AnyValue {
	if (typeof value === "string") return { stringValue: value };
	if (typeof value === "boolean") return { boolValue: value };
	return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
}

export function toKeyValues(attrs: Attributes | undefined): KeyValue[] {
	const out: KeyValue[] = [];
	for (const [key, value] of Object.entries(attrs ?? {})) {
		if (value === undefined) continue;
		if (typeof value === "number" && !Number.isFinite(value)) continue;
		out.push({ key, value: toValue(value) });
	}
	return out;
}

function nanos(ms: number): string {
	return `${Math.max(0, Math.round(ms))}000000`;
}

function attrKey(attrs: Attributes | undefined): string {
	return JSON.stringify(
		Object.entries(attrs ?? {})
			.filter(([, value]) => value !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
	);
}

function severityNumber(severity: LogSeverity): number {
	return severity === "error" ? 17 : severity === "warn" ? 13 : 9;
}

interface SpanRecord {
	traceId: string;
	spanId: string;
	parentSpanId?: string;
	name: string;
	kind: number;
	startTimeUnixNano: string;
	endTimeUnixNano?: string;
	attributes: KeyValue[];
	events: Array<{ timeUnixNano: string; name: string; attributes: KeyValue[] }>;
	status?: { code: number; message?: string };
}

class OtlpSpan implements SpanHandle {
	readonly record: SpanRecord;
	private readonly attrs = new Map<string, string | number | boolean>();
	private ended = false;
	private readonly onEnd: (span: OtlpSpan) => void;
	private readonly now: () => number;

	constructor(record: SpanRecord, attrs: Attributes, now: () => number, onEnd: (span: OtlpSpan) => void) {
		this.record = record;
		this.now = now;
		this.onEnd = onEnd;
		this.setAttributes(attrs);
	}

	setAttributes(attrs: Attributes): void {
		for (const [key, value] of Object.entries(attrs)) if (value !== undefined) this.attrs.set(key, value);
	}

	addEvent(name: string, attrs?: Attributes): void {
		this.record.events.push({ timeUnixNano: nanos(this.now()), name, attributes: toKeyValues(attrs) });
	}

	recordError(err: { name: string; message: string }): void {
		this.addEvent("exception", { "exception.type": err.name, "exception.message": err.message });
		this.record.status = { code: 2, message: err.message };
	}

	end(): void {
		if (this.ended) return;
		this.ended = true;
		this.record.endTimeUnixNano = nanos(this.now());
		this.record.attributes = toKeyValues(Object.fromEntries(this.attrs));
		this.onEnd(this);
	}
}

const NOOP_SPAN: SpanHandle = { setAttributes() {}, addEvent() {}, recordError() {}, end() {} };

interface HistogramState {
	attrs: Attributes;
	count: number;
	sum: number;
	min: number;
	max: number;
	buckets: number[];
}

export function createOtlpSink(options: OtlpSinkOptions): TelemetrySink {
	const now = options.now ?? Date.now;
	const doFetch = options.fetchImpl ?? fetch;
	const base = options.endpoint.replace(/\/+$/u, "");
	const resourceOf = (): { attributes: KeyValue[] } => ({
		attributes: toKeyValues(typeof options.resource === "function" ? options.resource() : options.resource),
	});
	const scope = { name: options.scopeName, version: options.scopeVersion };
	const spans: SpanRecord[] = [];
	const logs: unknown[] = [];
	const counters = new Map<string, Map<string, { attrs: Attributes; value: number }>>();
	const histograms = new Map<string, Map<string, HistogramState>>();
	let metricWindowStart = now();
	const inflight = new Set<Promise<void>>();
	let stopped = false;

	const post = (signal: string, body: unknown): void => {
		const request = (async () => {
			try {
				const response = await doFetch(`${base}/v1/${signal}`, {
					method: "POST",
					headers: { ...options.headers, "content-type": "application/json" },
					body: JSON.stringify(body),
					signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
				});
				// Drain so the connection is released; the response body is irrelevant.
				await response.arrayBuffer().catch(() => undefined);
			} catch {
				// Offline, collector down, CF Access rejected: dropped, never surfaced.
			}
		})();
		inflight.add(request);
		void request.finally(() => inflight.delete(request));
	};

	const flushSpans = (): void => {
		while (spans.length > 0) {
			const batch = spans.splice(0, BATCH_SIZE);
			post("traces", { resourceSpans: [{ resource: resourceOf(), scopeSpans: [{ scope, spans: batch }] }] });
		}
	};
	const flushLogs = (): void => {
		while (logs.length > 0) {
			const batch = logs.splice(0, BATCH_SIZE);
			post("logs", { resourceLogs: [{ resource: resourceOf(), scopeLogs: [{ scope, logRecords: batch }] }] });
		}
	};
	const flushMetrics = (): void => {
		const start = nanos(metricWindowStart);
		const end = nanos(now());
		metricWindowStart = now();
		const metrics: unknown[] = [];
		for (const [name, streams] of counters) {
			if (streams.size === 0) continue;
			metrics.push({
				name,
				sum: {
					aggregationTemporality: 1,
					isMonotonic: true,
					dataPoints: [...streams.values()].map((stream) => ({
						attributes: toKeyValues(stream.attrs),
						startTimeUnixNano: start,
						timeUnixNano: end,
						asDouble: stream.value,
					})),
				},
			});
		}
		for (const [name, streams] of histograms) {
			if (streams.size === 0) continue;
			metrics.push({
				name,
				histogram: {
					aggregationTemporality: 1,
					dataPoints: [...streams.values()].map((stream) => ({
						attributes: toKeyValues(stream.attrs),
						startTimeUnixNano: start,
						timeUnixNano: end,
						count: String(stream.count),
						sum: stream.sum,
						min: stream.min,
						max: stream.max,
						bucketCounts: stream.buckets.map(String),
						explicitBounds: HISTOGRAM_BOUNDS,
					})),
				},
			});
		}
		counters.clear();
		histograms.clear();
		if (metrics.length > 0)
			post("metrics", { resourceMetrics: [{ resource: resourceOf(), scopeMetrics: [{ scope, metrics }] }] });
	};

	const guard = (fn: () => void): void => {
		try {
			fn();
		} catch {
			/* telemetry must never surface into the agent */
		}
	};

	const batchTimer = setInterval(
		() =>
			guard(() => {
				flushSpans();
				flushLogs();
			}),
		options.batchIntervalMs ?? 5000,
	);
	const metricTimer = setInterval(() => guard(flushMetrics), options.metricIntervalMs);
	batchTimer.unref?.();
	metricTimer.unref?.();

	const enqueue = <T>(queue: T[], item: T, flush: () => void): void => {
		if (stopped) return;
		queue.push(item);
		if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE);
		if (queue.length >= BATCH_SIZE) flush();
	};

	const flushAll = async (): Promise<void> => {
		guard(() => {
			flushSpans();
			flushLogs();
			flushMetrics();
		});
		await Promise.allSettled([...inflight]);
	};

	return {
		startSpan(name, attrs, opts) {
			try {
				const parent = opts?.parent instanceof OtlpSpan ? opts.parent.record : undefined;
				const record: SpanRecord = {
					traceId: parent?.traceId ?? randomBytes(16).toString("hex"),
					spanId: randomBytes(8).toString("hex"),
					...(parent ? { parentSpanId: parent.spanId } : {}),
					name,
					kind: 1,
					startTimeUnixNano: nanos(opts?.startTime ?? now()),
					attributes: [],
					events: [],
				};
				return new OtlpSpan(record, attrs, now, (span) => enqueue(spans, span.record, flushSpans));
			} catch {
				return NOOP_SPAN;
			}
		},
		counter(name, value, attrs) {
			guard(() => {
				if (stopped || !Number.isFinite(value)) return;
				let streams = counters.get(name);
				if (!streams) {
					streams = new Map();
					counters.set(name, streams);
				}
				const key = attrKey(attrs);
				const stream = streams.get(key);
				if (stream) stream.value += value;
				else streams.set(key, { attrs: { ...attrs }, value });
			});
		},
		histogram(name, value, attrs) {
			guard(() => {
				if (stopped || !Number.isFinite(value)) return;
				let streams = histograms.get(name);
				if (!streams) {
					streams = new Map();
					histograms.set(name, streams);
				}
				const key = attrKey(attrs);
				let stream = streams.get(key);
				if (!stream) {
					stream = {
						attrs: { ...attrs },
						count: 0,
						sum: 0,
						min: value,
						max: value,
						buckets: new Array(HISTOGRAM_BOUNDS.length + 1).fill(0),
					};
					streams.set(key, stream);
				}
				stream.count += 1;
				stream.sum += value;
				stream.min = Math.min(stream.min, value);
				stream.max = Math.max(stream.max, value);
				const bucket = HISTOGRAM_BOUNDS.findIndex((bound) => value <= bound);
				stream.buckets[bucket === -1 ? HISTOGRAM_BOUNDS.length : bucket] += 1;
			});
		},
		log(body, attrs, severity = "info", span) {
			guard(() => {
				const owner = span instanceof OtlpSpan ? span.record : undefined;
				const time = nanos(now());
				enqueue(
					logs,
					{
						timeUnixNano: time,
						observedTimeUnixNano: time,
						severityNumber: severityNumber(severity),
						severityText: severity.toUpperCase(),
						body: { stringValue: body },
						attributes: toKeyValues(attrs),
						...(owner ? { traceId: owner.traceId, spanId: owner.spanId } : {}),
					},
					flushLogs,
				);
			});
		},
		flush: flushAll,
		async shutdown() {
			if (stopped) return;
			await flushAll();
			stopped = true;
			clearInterval(batchTimer);
			clearInterval(metricTimer);
		},
	};
}
