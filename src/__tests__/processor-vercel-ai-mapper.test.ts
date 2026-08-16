import { mapVercelAiSpan } from '../processor/vercel-ai-mapper';

describe('mapVercelAiSpan', () => {
  it('returns null for spans outside the ai.* namespace', () => {
    expect(mapVercelAiSpan('openai.chat.completions', { foo: 'bar' })).toBeNull();
    expect(mapVercelAiSpan('http.request', {})).toBeNull();
  });

  it('maps llm.model and llm.vendor from ai.model.id/ai.model.provider, normalizing provider suffixes', () => {
    const mapped = mapVercelAiSpan('ai.generateText', {
      'ai.model.id': 'gpt-4o',
      'ai.model.provider': 'openai.chat',
    });

    expect(mapped).not.toBeNull();
    expect(mapped!['llm.model']).toBe('gpt-4o');
    expect(mapped!['llm.vendor']).toBe('openai');
    expect(mapped!['span.type']).toBe('LLM');
  });

  it('falls back to gen_ai.* attributes for model/vendor when ai.* names are absent', () => {
    const mapped = mapVercelAiSpan('ai.generateText.doGenerate', {
      'gen_ai.request.model': 'claude-3-5-sonnet',
      'gen_ai.provider.name': 'anthropic',
    });

    expect(mapped!['llm.model']).toBe('claude-3-5-sonnet');
    expect(mapped!['llm.vendor']).toBe('anthropic');
  });

  it('defaults llm.vendor to vercel-ai when no provider attribute is present at all', () => {
    const mapped = mapVercelAiSpan('ai.generateText', { 'ai.model.id': 'gpt-4o' });
    expect(mapped!['llm.vendor']).toBe('vercel-ai');
  });

  describe('token usage: old vs new attribute names (vercel/ai#12801)', () => {
    it('reads deprecated promptTokens/completionTokens on generateText (the known upstream bug case)', () => {
      const mapped = mapVercelAiSpan('ai.generateText', {
        'ai.model.id': 'gpt-4o',
        'ai.usage.promptTokens': 120,
        'ai.usage.completionTokens': 45,
      });

      expect(mapped!['llm.usage.prompt_tokens']).toBe(120);
      expect(mapped!['llm.usage.completion_tokens']).toBe(45);
      expect(mapped!['llm.usage.source']).toBe('provider_usage');
      // The newer fields simply aren't present upstream yet -- must not be fabricated.
      expect(mapped!['llm.usage.total_tokens']).toBeUndefined();
      expect(mapped!['llm.usage.reasoning_tokens']).toBeUndefined();
      expect(mapped!['llm.usage.cached_input_tokens']).toBeUndefined();
    });

    it('reads the full newer usage attribute set on streamText', () => {
      const mapped = mapVercelAiSpan('ai.streamText', {
        'ai.model.id': 'gpt-4o',
        'ai.usage.inputTokens': 120,
        'ai.usage.outputTokens': 45,
        'ai.usage.totalTokens': 165,
        'ai.usage.reasoningTokens': 0,
        'ai.usage.cachedInputTokens': 32,
      });

      expect(mapped!['llm.usage.prompt_tokens']).toBe(120);
      expect(mapped!['llm.usage.completion_tokens']).toBe(45);
      expect(mapped!['llm.usage.total_tokens']).toBe(165);
      // reasoningTokens is 0, a legitimate value -- must not be treated as missing.
      expect(mapped!['llm.usage.reasoning_tokens']).toBe(0);
      expect(mapped!['llm.usage.cached_input_tokens']).toBe(32);
    });

    it('prefers the newer attribute names over the deprecated ones when both are present', () => {
      const mapped = mapVercelAiSpan('ai.streamText', {
        'ai.usage.inputTokens': 100,
        'ai.usage.promptTokens': 999,
        'ai.usage.outputTokens': 50,
        'ai.usage.completionTokens': 999,
      });

      expect(mapped!['llm.usage.prompt_tokens']).toBe(100);
      expect(mapped!['llm.usage.completion_tokens']).toBe(50);
    });

    it('does not throw and produces no usage attributes when usage is entirely absent (recordOutputs: false)', () => {
      expect(() => mapVercelAiSpan('ai.generateText', { 'ai.model.id': 'gpt-4o' })).not.toThrow();

      const mapped = mapVercelAiSpan('ai.generateText', { 'ai.model.id': 'gpt-4o' });
      expect(mapped!['llm.usage.prompt_tokens']).toBeUndefined();
      expect(mapped!['llm.usage.completion_tokens']).toBeUndefined();
      expect(mapped!['llm.usage.source']).toBeUndefined();
      expect(mapped!['llm.prompt']).toBeUndefined();
      expect(mapped!['llm.completion']).toBeUndefined();
    });
  });

  describe('prompt/completion text (recordInputs/recordOutputs gated)', () => {
    it('maps prompt and completion text when present', () => {
      const mapped = mapVercelAiSpan('ai.generateText', {
        'ai.model.id': 'gpt-4o',
        'ai.prompt': '{"messages":[{"role":"user","content":"hi"}]}',
        'ai.response.text': 'hello there',
        'ai.response.finishReason': 'stop',
      });

      expect(mapped!['llm.prompt']).toContain('hi');
      expect(mapped!['llm.completion']).toBe('hello there');
      expect(mapped!['llm.response']).toBe('hello there');
      expect(mapped!['llm.finish_reason']).toBe('stop');
    });

    it('skips prompt/completion silently (no error) when the SDK consumer disabled recordInputs/recordOutputs', () => {
      expect(() =>
        mapVercelAiSpan('ai.generateText.doGenerate', { 'ai.model.id': 'gpt-4o' }),
      ).not.toThrow();
    });
  });

  describe('tool call spans', () => {
    it('marks ai.toolCall spans as TOOL and maps tool attributes instead of llm.* fields', () => {
      const mapped = mapVercelAiSpan('ai.toolCall', {
        'ai.toolCall.name': 'getWeather',
        'ai.toolCall.id': 'call_123',
        'ai.toolCall.args': '{"city":"nyc"}',
        'ai.toolCall.result': '{"tempF":72}',
      });

      expect(mapped!['span.type']).toBe('TOOL');
      expect(mapped!['agent.tool.name']).toBe('getWeather');
      expect(mapped!['agent.tool.call_id']).toBe('call_123');
      expect(mapped!['agent.tool.input']).toBe('{"city":"nyc"}');
      expect(mapped!['agent.tool.output']).toBe('{"tempF":72}');
      expect(mapped!['llm.model']).toBeUndefined();
    });
  });

  it('never throws on malformed/empty attributes', () => {
    expect(() => mapVercelAiSpan('ai.generateText', {})).not.toThrow();
    expect(() => mapVercelAiSpan('ai.generateText', undefined as unknown as Record<string, unknown>)).not.toThrow();
  });
});
