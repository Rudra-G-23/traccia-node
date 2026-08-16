import { patchGroq, wrapGroqCreate } from '../instrumentation/groq';
import { getTracer } from '../auto';
import { SpanStatus, ISpan } from '../types';

jest.mock('../auto', () => ({
    getTracer: jest.fn()
}));

describe('Groq Instrumentation', () => {
    let mockSpan: ISpan;
    let mockTracer: any;

    beforeEach(() => {
        mockSpan = {
            attributes: {},
            setAttribute: jest.fn(function (this: any, key: string, value: unknown) {
                this.attributes[key] = value;
            }),
            end: jest.fn(),
            recordException: jest.fn(),
        } as unknown as ISpan;

        mockTracer = {
            startActiveSpan: jest.fn((name, fn) => fn(mockSpan))
        };

        (getTracer as jest.Mock).mockReturnValue(mockTracer);
        jest.clearAllMocks();
    });

    describe('patchGroq', () => {
        it('should patch when groq-sdk is available', () => {
            jest.doMock('groq-sdk', () => {
                return {
                    Groq: { prototype: { chat: {} } }
                };
            }, { virtual: true });
            const result = patchGroq();
            expect(result).toBe(true);
            jest.dontMock('groq-sdk');
        });

        it('should soft-fail (return false, not throw) when groq-sdk is not installed', () => {
            jest.doMock('groq-sdk', () => {
                throw new Error("Cannot find module 'groq-sdk'");
            }, { virtual: true });

            expect(() => patchGroq()).not.toThrow();

            jest.dontMock('groq-sdk');
        });
    });

    describe('wrapGroqCreate', () => {
        it('should create span and capture request + usage attributes for a non-streaming call', async () => {
            const mockCreateFn = jest.fn().mockResolvedValue({
                id: 'chatcmpl-123',
                model: 'llama-3.3-70b-versatile',
                choices: [{ message: { content: 'response text' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 }
            });

            const wrappedFn = wrapGroqCreate(mockCreateFn, {});

            await wrappedFn({
                model: 'llama-3.3-70b-versatile',
                messages: [
                    { role: 'system', content: 'You are a bot.' },
                    { role: 'user', content: 'Hello' }
                ]
            });

            expect(getTracer).toHaveBeenCalledWith('groq');
            expect(mockTracer.startActiveSpan).toHaveBeenCalledWith(
                'llm.groq.chat.completions',
                expect.any(Function),
            );

            expect(mockSpan.setAttribute).toHaveBeenCalledWith('llm.vendor', 'groq');
            expect(mockSpan.setAttribute).toHaveBeenCalledWith('llm.model', 'llama-3.3-70b-versatile');
            expect(mockSpan.setAttribute).toHaveBeenCalledWith('llm.prompt', 'Hello');
            expect(mockSpan.setAttribute).toHaveBeenCalledWith('llm.groq.messages', expect.any(String));
            expect(mockSpan.setAttribute).toHaveBeenCalledWith('llm.completion', 'response text');
            expect(mockSpan.setAttribute).toHaveBeenCalledWith('llm.response', 'response text');
            expect(mockSpan.setAttribute).toHaveBeenCalledWith('llm.finish_reason', 'stop');
            expect(mockSpan.setAttribute).toHaveBeenCalledWith('llm.usage.prompt_tokens', 10);
            expect(mockSpan.setAttribute).toHaveBeenCalledWith('llm.usage.completion_tokens', 20);
            expect(mockSpan.setAttribute).toHaveBeenCalledWith('llm.usage.total_tokens', 30);
            expect(mockSpan.setAttribute).toHaveBeenCalledWith('llm.usage.source', 'provider_usage');
            expect(mockSpan.end).toHaveBeenCalled();
        });

        it('extracts messages string correctly with non-string content or single message', async () => {
            const mockCreateFn = jest.fn().mockResolvedValue({});
            const wrappedFn = wrapGroqCreate(mockCreateFn, {});
            await wrappedFn({
                model: 'llama-3.3-70b-versatile',
                messages: [
                    { role: 'system', content: { complex: 'object' } }
                ]
            });
            expect(mockSpan.setAttribute).toHaveBeenCalledWith('llm.messages', expect.any(String));
        });

        it('falls back to resp.model when the model kwarg is absent', async () => {
            const mockCreateFn = jest.fn().mockResolvedValue({
                model: 'llama-3.3-70b-versatile',
                choices: [{ message: { content: 'hi' } }],
            });
            const wrappedFn = wrapGroqCreate(mockCreateFn, {});
            await wrappedFn({ messages: [{ role: 'user', content: 'hi' }] });

            expect(mockSpan.setAttribute).toHaveBeenCalledWith('llm.model', 'llama-3.3-70b-versatile');
        });

        it('skips span population for streaming calls instead of reading a Stream object', async () => {
            const streamObj = { _isStream: true };
            const mockCreateFn = jest.fn().mockResolvedValue(streamObj);
            const wrappedFn = wrapGroqCreate(mockCreateFn, {});

            const result = await wrappedFn({
                model: 'llama-3.3-70b-versatile',
                messages: [{ role: 'user', content: 'stream this' }],
                stream: true,
            });

            expect(result).toBe(streamObj);
            expect(mockSpan.setAttribute).toHaveBeenCalledWith('llm.streaming', true);
            expect(mockSpan.setAttribute).not.toHaveBeenCalledWith('llm.usage.total_tokens', expect.anything());
            expect(mockSpan.setAttribute).not.toHaveBeenCalledWith('llm.completion', expect.anything());
            expect(mockSpan.end).toHaveBeenCalled();
        });

        it('should capture errors', async () => {
            const error = new Error('Groq API Error');
            const mockCreateFn = jest.fn().mockRejectedValue(error);
            const wrappedFn = wrapGroqCreate(mockCreateFn, {});

            await expect(wrappedFn({ model: 'llama-3.3-70b-versatile' })).rejects.toThrow('Groq API Error');

            expect(mockSpan.recordException).toHaveBeenCalledWith(error);
            expect(mockSpan.status).toBe(SpanStatus.ERROR);
            expect(mockSpan.end).toHaveBeenCalled();
        });
    });
});
