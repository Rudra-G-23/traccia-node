/**
 * OTel `SpanProcessor` bridge for Vercel AI SDK spans.
 *
 * Unlike the OpenAI/Anthropic/Groq instrumentations, the Vercel AI SDK is never
 * monkey-patched: it emits its own OpenTelemetry spans natively (opt-in via
 * `experimental_telemetry: { isEnabled: true }`), against whatever TracerProvider the
 * host app has globally registered (e.g. `@vercel/otel` in `instrumentation.ts`).
 *
 * Those spans never pass through traccia's own `Tracer`/`Span` classes, so traccia's
 * existing `ISpanProcessor` pipeline (cost/token/guardrail/etc, see `./index.ts`) never
 * sees them -- that pipeline only fires from traccia's own `Span.end()`. This class is a
 * real `@opentelemetry/sdk-trace-base` `SpanProcessor` (a different interface) that
 * observes AI SDK spans as they end, remaps their attributes via `mapVercelAiSpan`, and
 * feeds a synthetic `ISpan` into traccia's `TracerProvider.notifySpanEnd()` so the
 * existing enrichment/export pipeline picks it up for free. It never mutates the
 * original span -- this is a read-only observer sitting alongside whatever else the host
 * app's OTel setup is doing with it.
 */

import type { SpanProcessor as OTelSpanProcessor, ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { SpanStatusCode } from '@opentelemetry/api';
import { ISpan, ISpanContext, SpanEvent, SpanStatus } from '../types';
import type { TracerProvider } from '../tracer/provider';
import { mapVercelAiSpan } from './vercel-ai-mapper';

const NS_PER_SEC = 1_000_000_000;

function hrTimeToNs(hrTime: readonly [number, number]): number {
  return hrTime[0] * NS_PER_SEC + hrTime[1];
}

function mapStatus(code: SpanStatusCode): SpanStatus {
  if (code === SpanStatusCode.ERROR) return SpanStatus.ERROR;
  if (code === SpanStatusCode.OK) return SpanStatus.OK;
  return SpanStatus.UNSET;
}

/**
 * Minimal `ISpan` wrapping an already-finished OTel `ReadableSpan`'s data, just enough
 * to flow through traccia's `ISpanProcessor` pipeline. `end()`/`recordException()` are
 * no-ops: the AI SDK already ended this span, we're only replaying its data.
 */
class SyntheticSpan implements ISpan {
  attributes: Record<string, unknown>;
  events: SpanEvent[] = [];
  status: SpanStatus;
  statusDescription?: string;
  startTimeNs: number;
  endTimeNs?: number;
  name: string;
  parentSpanId?: string;
  context: ISpanContext;

  constructor(opts: {
    name: string;
    attributes: Record<string, unknown>;
    context: ISpanContext;
    parentSpanId?: string;
    startTimeNs: number;
    endTimeNs: number;
    status: SpanStatus;
    statusDescription?: string;
  }) {
    this.name = opts.name;
    this.attributes = opts.attributes;
    this.context = opts.context;
    this.parentSpanId = opts.parentSpanId;
    this.startTimeNs = opts.startTimeNs;
    this.endTimeNs = opts.endTimeNs;
    this.status = opts.status;
    this.statusDescription = opts.statusDescription;
  }

  get durationNs(): number | undefined {
    return this.endTimeNs !== undefined ? this.endTimeNs - this.startTimeNs : undefined;
  }

  setAttribute(key: string, value: unknown): void {
    this.attributes[key] = value;
  }

  addEvent(name: string, attributes?: Record<string, unknown>): void {
    this.events.push({ name, timestamp: this.endTimeNs ?? this.startTimeNs, attributes });
  }

  end(): void {
    // No-op: the AI SDK already ended this span; we only observe it.
  }

  recordException(): void {
    // No-op: any exception is already reflected in `status` by the time onEnd fires.
  }

  isRecording(): boolean {
    return false;
  }
}

export interface VercelAiSpanProcessorOptions {
  /** traccia's own TracerProvider -- remapped spans are fed into its notifySpanEnd(). */
  tracerProvider: TracerProvider;
}

/**
 * Real OTel `SpanProcessor` that bridges Vercel AI SDK spans into traccia's pipeline.
 *
 * Register it wherever the host app's TracerProvider is actually constructed:
 * - If traccia's own `init()` owns that construction (no other OTel SDK registered
 *   first), this happens automatically -- see `auto.ts`.
 * - If an existing OTel setup (e.g. `@vercel/otel`) already registered its own provider,
 *   OTel JS SDK v2.x has no API to attach a processor after construction, so the host
 *   app must pass this processor in explicitly:
 *
 *   ```ts
 *   // instrumentation.ts
 *   import { registerOTel } from '@vercel/otel';
 *   import { VercelAiSpanProcessor, getTracerProvider } from 'traccia-node';
 *   registerOTel({ spanProcessors: [new VercelAiSpanProcessor({ tracerProvider: getTracerProvider() })] });
 *   ```
 */
export class VercelAiSpanProcessor implements OTelSpanProcessor {
  private readonly tracerProvider: TracerProvider;

  constructor(options: VercelAiSpanProcessorOptions) {
    this.tracerProvider = options.tracerProvider;
  }

  onStart(): void {
    // No-op: enrichment happens on span end, once usage/output are final.
  }

  onEnd(span: ReadableSpan): void {
    try {
      const mapped = mapVercelAiSpan(span.name, span.attributes as Record<string, unknown>);
      if (!mapped) {
        return;
      }

      const spanContext = span.spanContext();
      const synthetic = new SyntheticSpan({
        name: span.name,
        attributes: mapped,
        context: {
          traceId: spanContext.traceId,
          spanId: spanContext.spanId,
          traceFlags: spanContext.traceFlags,
        },
        parentSpanId: span.parentSpanContext?.spanId,
        startTimeNs: hrTimeToNs(span.startTime),
        endTimeNs: hrTimeToNs(span.endTime),
        status: mapStatus(span.status.code),
        statusDescription: span.status.message,
      });

      this.tracerProvider.notifySpanEnd(synthetic);
    } catch {
      // Enrichment failures must never affect the host app's own tracing pipeline.
    }
  }

  async forceFlush(): Promise<void> {
    // No-op: traccia's own BatchSpanProcessor (on tracerProvider) owns flushing/export.
  }

  async shutdown(): Promise<void> {
    // No-op: this processor holds no resources of its own.
  }
}

/**
 * Best-effort dynamic registration for providers that still support it (pre-2.x OTel
 * SDKs, or any provider implementation that kept an `addSpanProcessor` method). Returns
 * `false` -- never throws -- if the currently-registered provider doesn't support this,
 * which is the expected/common case on OTel JS SDK v2.x; the constructor-time path in
 * `auto.ts` and the documented manual `spanProcessors` wiring are the supported routes.
 */
export function tryDynamicRegister(tracerProvider: TracerProvider): boolean {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { trace } = require('@opentelemetry/api') as typeof import('@opentelemetry/api');
    const globalProvider = trace.getTracerProvider() as unknown as {
      getDelegate?: () => unknown;
    };
    const delegate =
      typeof globalProvider.getDelegate === 'function' ? globalProvider.getDelegate() : globalProvider;

    const addSpanProcessor = (delegate as { addSpanProcessor?: (p: OTelSpanProcessor) => void })
      ?.addSpanProcessor;
    if (typeof addSpanProcessor !== 'function') {
      return false;
    }

    addSpanProcessor.call(delegate, new VercelAiSpanProcessor({ tracerProvider }));
    return true;
  } catch {
    return false;
  }
}
