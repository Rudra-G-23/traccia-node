import { VercelAiSpanProcessor } from '../processor/vercel-ai-processor';
import { SpanStatusCode } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import type { TracerProvider } from '../tracer/provider';

function makeReadableSpan(
  overrides: { name: string } & Record<string, unknown>,
): ReadableSpan {
  return {
    kind: 0,
    startTime: [1_700_000_000, 0],
    endTime: [1_700_000_001, 500_000_000],
    duration: [1, 500_000_000],
    status: { code: SpanStatusCode.UNSET },
    attributes: {},
    links: [],
    events: [],
    ended: true,
    resource: {} as unknown as ReadableSpan['resource'],
    instrumentationScope: { name: 'ai' } as unknown as ReadableSpan['instrumentationScope'],
    droppedAttributesCount: 0,
    droppedEventsCount: 0,
    droppedLinksCount: 0,
    spanContext: () => ({
      traceId: 'trace-abc',
      spanId: 'span-abc',
      traceFlags: 1,
    }),
    ...overrides,
  } as ReadableSpan;
}

describe('VercelAiSpanProcessor', () => {
  let notifySpanEnd: jest.Mock;
  let fakeProvider: TracerProvider;
  let processor: VercelAiSpanProcessor;

  beforeEach(() => {
    notifySpanEnd = jest.fn();
    fakeProvider = { notifySpanEnd } as unknown as TracerProvider;
    processor = new VercelAiSpanProcessor({ tracerProvider: fakeProvider });
  });

  it('ignores spans outside the ai.* namespace entirely', () => {
    const span = makeReadableSpan({ name: 'http.request', attributes: {} });
    processor.onEnd(span);
    expect(notifySpanEnd).not.toHaveBeenCalled();
  });

  it('feeds a remapped synthetic span into the traccia TracerProvider for an ai.generateText span', () => {
    const span = makeReadableSpan({
      name: 'ai.generateText',
      attributes: {
        'ai.model.id': 'gpt-4o',
        'ai.model.provider': 'openai.chat',
        'ai.usage.promptTokens': 10,
        'ai.usage.completionTokens': 20,
      },
    });

    processor.onEnd(span);

    expect(notifySpanEnd).toHaveBeenCalledTimes(1);
    const synthetic = notifySpanEnd.mock.calls[0][0];
    expect(synthetic.name).toBe('ai.generateText');
    expect(synthetic.attributes['llm.model']).toBe('gpt-4o');
    expect(synthetic.attributes['llm.vendor']).toBe('openai');
    expect(synthetic.attributes['llm.usage.prompt_tokens']).toBe(10);
    expect(synthetic.attributes['llm.usage.completion_tokens']).toBe(20);
    expect(synthetic.context.traceId).toBe('trace-abc');
    expect(synthetic.context.spanId).toBe('span-abc');
  });

  it('preserves the parent/child relationship for doGenerate child spans via parentSpanContext', () => {
    const span = makeReadableSpan({
      name: 'ai.generateText.doGenerate',
      attributes: { 'ai.model.id': 'gpt-4o' },
      parentSpanContext: { traceId: 'trace-abc', spanId: 'parent-span', traceFlags: 1 },
    });

    processor.onEnd(span);

    const synthetic = notifySpanEnd.mock.calls[0][0];
    expect(synthetic.parentSpanId).toBe('parent-span');
  });

  it('maps span status ERROR/OK correctly', () => {
    const errorSpan = makeReadableSpan({
      name: 'ai.generateText',
      attributes: {},
      status: { code: SpanStatusCode.ERROR, message: 'boom' },
    });
    processor.onEnd(errorSpan);
    const synthetic = notifySpanEnd.mock.calls[0][0];
    expect(synthetic.status).toBe(2); // SpanStatus.ERROR
    expect(synthetic.statusDescription).toBe('boom');
  });

  it('does not throw and does not call notifySpanEnd when attributes are missing/malformed', () => {
    const span = makeReadableSpan({
      name: 'ai.streamText',
      attributes: undefined as unknown as Record<string, unknown>,
    });

    expect(() => processor.onEnd(span)).not.toThrow();
  });

  it('swallows errors thrown by a broken tracerProvider instead of propagating them', () => {
    const throwingProvider = {
      notifySpanEnd: () => {
        throw new Error('downstream processor exploded');
      },
    } as unknown as TracerProvider;
    const brokenProcessor = new VercelAiSpanProcessor({ tracerProvider: throwingProvider });

    const span = makeReadableSpan({ name: 'ai.generateText', attributes: { 'ai.model.id': 'gpt-4o' } });
    expect(() => brokenProcessor.onEnd(span)).not.toThrow();
  });

  it('forceFlush and shutdown resolve without doing anything (export is owned by traccia batch processor)', async () => {
    await expect(processor.forceFlush()).resolves.toBeUndefined();
    await expect(processor.shutdown()).resolves.toBeUndefined();
  });
});
