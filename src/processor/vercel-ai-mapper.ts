/**
 * Attribute remapping for Vercel AI SDK spans (npm `ai`) onto traccia's `llm.*` schema.
 *
 * The AI SDK emits its own OpenTelemetry spans natively (via `experimental_telemetry`)
 * instead of being monkey-patched like OpenAI/Anthropic/Groq. This module is the pure,
 * side-effect-free half of that bridge: given a finished span's name + attributes, it
 * decides whether the span belongs to the AI SDK and, if so, returns a remapped
 * `llm.*`-shaped attribute set. Kept separate from the OTel `SpanProcessor` plumbing
 * (`vercel-ai-processor.ts`) so it's testable without constructing real OTel spans.
 *
 * Attribute names verified against https://ai-sdk.dev/docs/ai-sdk-core/telemetry and
 * https://github.com/vercel/ai/issues/12801 (2026-08). Both are "experimental" and have
 * changed names before -- re-verify if spans stop mapping cleanly after an `ai` upgrade.
 */

/** Span names the AI SDK emits under the legacy `ai.*` namespace this module targets. */
const AI_SPAN_NAME_PREFIX = 'ai.';

function readString(attrs: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = attrs[key];
    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

function readNumber(attrs: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = attrs[key];
    if (value != null && typeof value === 'number') {
      return value;
    }
  }
  return undefined;
}

/**
 * Normalize `ai.model.provider`/`gen_ai.provider.name` values like `openai.chat` or
 * `anthropic.messages` down to a bare vendor name, matching the convention the
 * OpenAI/Anthropic/Groq instrumentations use for `llm.vendor`.
 */
function normalizeVendor(vendor: string): string {
  const dotIndex = vendor.indexOf('.');
  return dotIndex === -1 ? vendor : vendor.slice(0, dotIndex);
}

function mapUsage(attrs: Record<string, unknown>, out: Record<string, unknown>): void {
  // Prefer the newer attribute names when present, fall back to the deprecated ones.
  // See vercel/ai#12801: generateText/generateObject currently only emit the deprecated
  // promptTokens/completionTokens names; streamText emits both.
  const promptTokens = readNumber(attrs, 'ai.usage.inputTokens', 'ai.usage.promptTokens');
  const completionTokens = readNumber(attrs, 'ai.usage.outputTokens', 'ai.usage.completionTokens');
  const totalTokens = readNumber(attrs, 'ai.usage.totalTokens');
  const reasoningTokens = readNumber(attrs, 'ai.usage.reasoningTokens');
  const cachedInputTokens = readNumber(
    attrs,
    'ai.usage.cachedInputTokens',
    'gen_ai.usage.cache_read.input_tokens',
  );

  if (promptTokens != null) {
    out['llm.usage.prompt_tokens'] = promptTokens;
  }
  if (completionTokens != null) {
    out['llm.usage.completion_tokens'] = completionTokens;
  }
  if (totalTokens != null) {
    out['llm.usage.total_tokens'] = totalTokens;
  }
  if (reasoningTokens != null) {
    out['llm.usage.reasoning_tokens'] = reasoningTokens;
  }
  if (cachedInputTokens != null) {
    out['llm.usage.cached_input_tokens'] = cachedInputTokens;
  }
  if (promptTokens != null || completionTokens != null) {
    out['llm.usage.source'] = 'provider_usage';
  }
}

function mapModelAndVendor(attrs: Record<string, unknown>, out: Record<string, unknown>): void {
  const model = readString(attrs, 'ai.model.id', 'gen_ai.request.model');
  if (model) {
    out['llm.model'] = model;
  }

  const vendor = readString(attrs, 'ai.model.provider', 'gen_ai.provider.name', 'gen_ai.system');
  if (vendor) {
    out['llm.vendor'] = normalizeVendor(vendor);
  }
}

function mapPromptAndCompletion(attrs: Record<string, unknown>, out: Record<string, unknown>): void {
  // Only present when the SDK consumer left recordInputs/recordOutputs enabled
  // (they default to true, but can be disabled per-call). Absence is expected
  // and must not be treated as an error.
  const prompt = readString(attrs, 'ai.prompt', 'gen_ai.input.messages');
  if (prompt) {
    out['llm.prompt'] = prompt;
  }

  const messages = readString(attrs, 'ai.prompt.messages');
  if (messages) {
    out['llm.messages'] = messages;
    out['llm.vercel_ai.messages'] = messages;
  }

  const completion = readString(attrs, 'ai.response.text', 'gen_ai.output.messages');
  if (completion) {
    out['llm.completion'] = completion;
    out['llm.response'] = completion;
  }

  const toolCalls = readString(attrs, 'ai.response.toolCalls');
  if (toolCalls) {
    out['llm.tool_calls'] = toolCalls;
  }

  const finishReason = readString(attrs, 'ai.response.finishReason');
  if (finishReason) {
    out['llm.finish_reason'] = finishReason;
  }
}

function mapToolCallSpan(attrs: Record<string, unknown>, out: Record<string, unknown>): void {
  const toolName = readString(attrs, 'ai.toolCall.name', 'gen_ai.tool.name');
  if (toolName) {
    out['agent.tool.name'] = toolName;
  }
  const toolCallId = readString(attrs, 'ai.toolCall.id', 'gen_ai.tool.call.id');
  if (toolCallId) {
    out['agent.tool.call_id'] = toolCallId;
  }
  const toolArgs = readString(attrs, 'ai.toolCall.args', 'gen_ai.tool.call.arguments');
  if (toolArgs) {
    out['agent.tool.input'] = toolArgs;
  }
  const toolResult = readString(attrs, 'ai.toolCall.result', 'gen_ai.tool.call.result');
  if (toolResult) {
    out['agent.tool.output'] = toolResult;
  }
}

/**
 * Remap a finished Vercel AI SDK span's attributes onto traccia's `llm.*` schema.
 *
 * Returns `null` if the span doesn't belong to the AI SDK (name doesn't start with
 * `ai.`), so callers can cheaply skip every other span passing through the same
 * OTel pipeline.
 */
export function mapVercelAiSpan(
  name: string,
  attributes: Record<string, unknown>,
): Record<string, unknown> | null {
  if (typeof name !== 'string' || !name.startsWith(AI_SPAN_NAME_PREFIX)) {
    return null;
  }

  const attrs = attributes || {};
  const out: Record<string, unknown> = { ...attrs };

  const isToolCall = name === 'ai.toolCall' || name.endsWith('.toolCall');
  if (isToolCall) {
    out['span.type'] = 'TOOL';
    mapToolCallSpan(attrs, out);
    return out;
  }

  out['span.type'] = 'LLM';
  out['llm.vendor'] = out['llm.vendor'] ?? 'vercel-ai';
  mapModelAndVendor(attrs, out);
  mapUsage(attrs, out);
  mapPromptAndCompletion(attrs, out);

  return out;
}
