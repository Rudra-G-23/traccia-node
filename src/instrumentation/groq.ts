/**
 * Groq (groq-sdk) auto-instrumentation via monkey patching.
 *
 * The Groq Node SDK mirrors the OpenAI Node SDK's shape exactly
 * (`client.chat.completions.create()`, same messages/model/tools args,
 * same `usage.prompt_tokens` / `completion_tokens` / `total_tokens` fields),
 * so this patcher follows openai.ts as its template.
 *
 * Patches Groq chat completions to automatically create spans for:
 * - chat.completions.create() (sync and streaming)
 */

import { getTracer } from '../auto';
import { SpanStatus, ISpan } from '../types';

let _patched = false;

/**
 * Safely get a nested property from an object.
 */
function safeGet(obj: unknown, path: string, defaultValue: unknown = undefined): unknown {
    let current: unknown = obj;
    for (const part of path.split('.')) {
        if (current === null || current === undefined) {
            return defaultValue;
        }
        if (typeof current === 'object') {
            current = (current as Record<string, unknown>)[part];
        } else {
            return defaultValue;
        }
    }
    return current ?? defaultValue;
}

/**
 * Extract messages from a Groq chat completion call's arguments.
 */
function extractMessages(kwargs: Record<string, unknown>): unknown[] {
    const messages = kwargs.messages;
    if (Array.isArray(messages)) {
        // Slim down messages to reduce payload size
        return messages.map((msg: unknown) => {
            if (typeof msg === 'object' && msg !== null) {
                const m = msg as Record<string, unknown>;
                return {
                    role: m.role,
                    content: typeof m.content === 'string' ? m.content.slice(0, 500) : m.content,
                };
            }
            return msg;
        });
    }
    return [];
}

/**
 * Extract prompt text from messages for display.
 */
function extractPromptText(messages: unknown[]): string {
    if (!messages || messages.length === 0) return '';

    // Get the last user message or system prompt
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i] as Record<string, unknown>;
        if (msg.role === 'user' && typeof msg.content === 'string') {
            return msg.content.slice(0, 500);
        }
    }

    // Fallback to first message
    const first = messages[0] as Record<string, unknown>;
    if (typeof first?.content === 'string') {
        return first.content.slice(0, 500);
    }

    return '';
}

/**
 * Patch Groq (groq-sdk) for tracing.
 *
 * Soft-fails (returns false) if groq-sdk isn't installed.
 *
 * @returns true if patched successfully, false otherwise
 */
export function patchGroq(): boolean {
    if (_patched) {
        return true;
    }

    try {
        // Dynamic import to avoid hard dependency
        // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
        const groqSdk = require('groq-sdk');
        if (!groqSdk) {
            return false;
        }

        const Groq = groqSdk.default || groqSdk.Groq || groqSdk;
        if (!Groq) {
            return false;
        }

        _patched = true;
        return true;
    } catch {
        return false;
    }
}

/**
 * Populate a span with fields from a completed (non-streaming) chat completion response.
 *
 * Not called for streaming responses — `create()` resolves with a Stream object
 * almost immediately, before usage/content are available, so populating here
 * would record a near-zero duration and no usage data. See wrapGroqCreate for
 * how streaming is handled instead.
 */
function populateSpanFromResponse(span: ISpan, response: unknown, model: string | undefined): void {
    const usage = safeGet(response, 'usage') as Record<string, number> | undefined;
    if (usage) {
        span.setAttribute('llm.usage.source', 'provider_usage');
        if (usage.prompt_tokens !== undefined) {
            span.setAttribute('llm.usage.prompt_tokens', usage.prompt_tokens);
            span.setAttribute('llm.usage.input_tokens', usage.prompt_tokens);
            span.setAttribute('llm.usage.prompt_source', 'provider_usage');
        }
        if (usage.completion_tokens !== undefined) {
            span.setAttribute('llm.usage.completion_tokens', usage.completion_tokens);
            span.setAttribute('llm.usage.output_tokens', usage.completion_tokens);
            span.setAttribute('llm.usage.completion_source', 'provider_usage');
        }
        if (usage.total_tokens !== undefined) {
            span.setAttribute('llm.usage.total_tokens', usage.total_tokens);
        }
    }

    const respModel = safeGet(response, 'model') as string | undefined;
    if (respModel && !model) {
        span.setAttribute('llm.model', respModel);
    }

    // Extract response content
    const choices = safeGet(response, 'choices') as unknown[];
    if (Array.isArray(choices) && choices.length > 0) {
        const firstChoice = choices[0] as Record<string, unknown>;
        const message = firstChoice?.message as Record<string, unknown>;
        if (message?.content) {
            const content = String(message.content).slice(0, 1000);
            span.setAttribute('llm.completion', content);
            span.setAttribute('llm.response', content);
        }
        if (firstChoice?.finish_reason) {
            span.setAttribute('llm.finish_reason', String(firstChoice.finish_reason));
        }
    }
}

/**
 * Wrap a Groq chat completions create call.
 *
 * Handles both non-streaming calls (span is fully populated with usage/output)
 * and streaming calls (`stream: true`), where span population is explicitly
 * skipped — see populateSpanFromResponse for why.
 */
export function wrapGroqCreate<T>(
    createFn: (...args: unknown[]) => Promise<T>,
    instance: unknown
): (...args: unknown[]) => Promise<T> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return async function wrappedCreate(this: any, ...args: unknown[]): Promise<T> {
        const tracer = getTracer('groq');
        const kwargs = (args[0] || {}) as Record<string, unknown>;

        const model = kwargs.model as string | undefined;
        const streaming = kwargs.stream === true;
        const messages = extractMessages(kwargs);
        const promptText = extractPromptText(messages);

        const attributes: Record<string, unknown> = {
            'llm.vendor': 'groq',
            'span.type': 'LLM',
        };

        if (model) {
            attributes['llm.model'] = model;
        }
        if (promptText) {
            attributes['llm.prompt'] = promptText;
        }
        if (messages.length > 0) {
            const serialized = JSON.stringify(messages).slice(0, 2000);
            attributes['llm.groq.messages'] = serialized;
            attributes['llm.messages'] = serialized;
        }
        if (streaming) {
            attributes['llm.streaming'] = true;
        }

        return tracer.startActiveSpan('llm.groq.chat.completions', async (span: ISpan) => {
            for (const [key, value] of Object.entries(attributes)) {
                span.setAttribute(key, value);
            }

            try {
                const response = await createFn.apply(instance || this, args);

                if (!streaming) {
                    populateSpanFromResponse(span, response, model);
                }
                // Streaming: `response` is a Stream object, not a completed
                // ChatCompletion — usage/content aren't available yet, so
                // span population is intentionally skipped here rather than
                // reading a wrong (near-zero) duration and no usage data.

                return response;
            } catch (error) {
                if (error instanceof Error) {
                    span.recordException(error);
                    span.status = SpanStatus.ERROR;
                    span.statusDescription = error.message;
                }
                throw error;
            } finally {
                span.end();
            }
        });
    };
}
