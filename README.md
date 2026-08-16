# Traccia SDK for Javascript/TypeScript

[![MIT License](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](https://opensource.org/licenses/MIT)
[![NPM Version](https://img.shields.io/npm/v/@traccia/sdk.svg?style=flat-square)](https://www.npmjs.com/package/@traccia/sdk)
[![TypeScript](https://img.shields.io/badge/TypeScript-Ready-blue.svg?style=flat-square)](https://www.typescriptlang.org/)
[![Socket Badge](https://badge.socket.dev/npm/package/@traccia/sdk)](https://badge.socket.dev/npm/package/@traccia/sdk)
[![Snyk](https://img.shields.io/badge/Snyk-0%20Vulnerabilities-success?style=flat-square&logo=snyk)](https://security.snyk.io/package/npm/%40traccia%2Fsdk)

**Production-ready distributed tracing for AI agents and LLM applications**

Traccia is a lightweight, high-performance Javascript/TypeScript SDK for observability, evaluation, and tracing of AI agents, LLM applications, and complex distributed systems. Built on OpenTelemetry standards with specialized instrumentation for AI workloads.

---

## Features

- **Automatic Instrumentation**: Auto-patch OpenAI, Anthropic, Gemini (`@google/genai`), Groq (`groq-sdk`), LangChain support.
- **Vercel AI SDK Support**: Remaps `ai.*` OpenTelemetry spans from `generateText`/`streamText`/`generateObject`/`embed` onto the same `llm.*` schema — see [Vercel AI SDK](#vercel-ai-sdk-ai).
- **LLM-Aware Tracing**: Track tokens, costs, prompts, and completions automatically.
- **Zero-Config Start**: Simple `startTracing()` call with automatic config discovery.
- **Decorator-Based**: Trace any function with the `@observe` decorator.
- **Multiple Exporters**: OTLP (compatible with Grafana Tempo, Jaeger, Zipkin) and Console exporters.
- **Production-Ready**: Rate limiting, typed errors, config validation, robust flushing.
- **Type-Safe**: Full TypeScript support with `TracciaError` hierarchy.
- **High Performance**: Efficient batching, async support, minimal overhead.
- **W3C Trace Context**: Native distributed tracing header propagation.
- **Governance & Policies**: Trace evidence enrichment, `disclosure()`, lifecycle hooks, and runtime `govern()` policy enforcement.
- **Agent Identity**: Centralized configuration mapping to OTel resource attributes.
- **Prompt Management**: `loadPrompt` / `prefetchPrompts` with cache, stale-while-revalidate, fallback, and `traccia.prompt.*` span identity.
- **Offline Evaluation**: `evaluate()` runs a task and scorers over a dataset and saves an experiment you can open, compare, and attach on promote.

---

## Quick Start

### Installation

```bash
npm install @traccia/sdk
```

### Basic Usage

Initialize the SDK and trace your application functions using decorators.

```typescript
import { Traccia, observe } from '@traccia/sdk';

// Initialize (auto-loads from traccia.toml or env vars if present)
await Traccia.init();

// Trace any function
class Service {
  @observe()
  async doWork(input: string) {
    return `Processed: ${input}`;
  }
}

const service = new Service();
await service.doWork('hello');
```

### Load a versioned prompt

Fetch prompts from your Traccia library by name and deploy label. Compiling fills `{{variables}}` and stamps the active span with prompt identity.

```typescript
import { init, observe, loadPrompt, prefetchPrompts } from '@traccia/sdk';

await init({ apiKey: '...', promptCacheTtlS: 60 });
await prefetchPrompts(['support-reply']); // optional warm-up

const reply = observe({ type: 'llm' })(async (question: string) => {
  const prompt = await loadPrompt({
    name: 'support-reply',
    label: 'production',
    fallback: {
      type: 'chat',
      messages: [{ role: 'system', content: 'You are a helpful assistant.' }],
    },
  });
  const messages = prompt.compile({ question });
  // pass messages to your LLM client
  return messages;
});
```

Requires the [Traccia platform](https://app.traccia.ai): create a workspace API key under **Settings → API Keys**. Tracing and prompt fetch use the same key and default to `https://api.traccia.ai`. Pass an explicit `fallback` so agents can still run if a fetch fails. See [Prompts in the SDK](https://traccia.ai/docs/sdk/prompts).

### Run an experiment

`evaluate()` runs a task and scorers over a dataset. By default the run is saved as an experiment you can open in the app under **Evaluate → Experiments**, compare against other runs, and attach when you promote a prompt. Use the same workspace API key as tracing and `loadPrompt`.

```typescript
import { init, evaluate, loadPrompt } from "@traccia/sdk";

await init({ apiKey: "..." });

const prompt = await loadPrompt({ name: "support-reply", label: "production" });

const result = await evaluate({
  name: "support-reply-v3",
  data: "support-golden", // platform dataset name or UUID
  task: async (inp) => {
    const messages = prompt.compile(inp);
    return callModel(messages);
  },
  scorers: ["exact_match"], // builtins, platform names/ids, or functions
  prompt: "support-reply",  // labels the experiment cell with this prompt
});
console.log(result.summary());
console.log(result.url);
```

- **Persist is on by default.** Set `persist: false` for a local-only loop (no experiment URL).
- **Inline rows** work as `[{ input: { ... }, expected: "..." }]`. With persist on, Traccia still saves a full experiment (helper datasets named `sdk-eval/...` are hidden on **Evaluate → Datasets** unless you turn on **Show SDK-Created**).
- **Builtins** run in-process: `exact_match`, `contains`, `json_valid`. Mix in platform scorers (LLM-as-judge, code) by name or UUID. Pass `providerKeys` for judges.
- **One throwing row does not abort the run.** That cell records `error`; other items still score. Configuration and API failures raise `EvaluateError`.
- The task always receives the row's `input` object only. Wrapper fields are camelCase (`experimentId`, `persistError`); row payloads stay snake_case.

See [Evaluate in the SDK](https://traccia.ai/docs/sdk/evaluate) and the walkthrough [Run Experiments From Code](https://traccia.ai/docs/guides/sdk-evaluate).

### Integration with LLMs (LangChain)

Seamlessly integrate with LangChain to automatically track model usage, tokens, and latency.

```typescript
import { Traccia, observe } from '@traccia/sdk';
import { ChatOpenAI } from '@langchain/openai';
import { TracciaCallbackHandler } from '@traccia/sdk/integrations';

await Traccia.init();

const model = new ChatOpenAI({
  modelName: 'gpt-4',
  callbacks: [new TracciaCallbackHandler()],
});

@observe({ type: 'llm' })
async function generateText(prompt: string) {
  const res = await model.invoke(prompt);
  return res.content;
}

// Automatically tracks: model, tokens, cost, prompt, completion, latency
const text = await generateText("Write a haiku about TypeScript");
```

### Gemini (`@google/genai`)

Wrap `client.interactions.create` to trace the Gemini **Interactions API** (`@google/genai` `>=2.9.0`, tested against `2.17.1`). This is the only Gemini surface instrumented today — `models.generateContent` is not covered.

```typescript
import { Traccia, wrapGeminiInteractionsCreate } from '@traccia/sdk';
import { GoogleGenAI } from '@google/genai';

await Traccia.init();

const client = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

client.interactions.create = wrapGeminiInteractionsCreate(
  client.interactions.create.bind(client.interactions),
  client.interactions,
);

const response = await client.interactions.create({
  model: 'models/gemini-2.5-flash',
  input: 'Write a haiku about TypeScript',
});
```

Captures `llm.model`, `llm.prompt`, `llm.completion`, `llm.previous_interaction_id` (multi-turn), and token usage read directly from the provider's `usage.total_*` fields (`total_input_tokens`, `total_output_tokens`, `total_thought_tokens`, `total_cached_tokens`, `total_tool_use_tokens`, `total_tokens`) — never synthesized from input+output, so thinking/cache/tool tokens aren't dropped.

**Streaming (`stream: true`)**: the span is still created and ends with request attributes (`llm.streaming: true`), but usage/completion population is intentionally skipped — `create()` resolves with a `Stream` object almost immediately, before the model has produced output, so populating from it would record a near-zero duration and no usage data.

### Vercel AI SDK (`ai`)

**This integration works fundamentally differently from OpenAI/Anthropic/Gemini/Groq above.** Those integrations monkey-patch a client method (`patchOpenAI()`, `wrapGeminiInteractionsCreate()`, etc.) because there's no other way to observe those SDKs. The Vercel AI SDK (`generateText`, `streamText`, `generateObject`, `streamObject`, `embed`) is different: when you pass `experimental_telemetry: { isEnabled: true }` to a call, it emits its own OpenTelemetry spans (`ai.generateText`, `ai.generateText.doGenerate`, `ai.streamText.doStream`, `ai.toolCall`, …) directly. There is no client to patch — traccia instead ships a **span processor** that recognizes those spans as they pass through the OTel pipeline and remaps their attributes onto the same `llm.*` schema the other integrations use, so exports look consistent regardless of vendor. Nothing to wrap, no `patchX()` call for this one.

**Prerequisites — both are required, neither is optional:**

1. **`experimental_telemetry` must be enabled per call.** It's off by default in the AI SDK; traccia cannot turn it on for you:
   ```typescript
   import { generateText } from 'ai';

   const result = await generateText({
     model: openai('gpt-4o'),
     prompt: 'Write a haiku about TypeScript',
     experimental_telemetry: { isEnabled: true }, // required, off by default
   });
   ```
2. **An OTel `TracerProvider` must already be registered in your app.** The AI SDK's spans go nowhere without one — typically `@vercel/otel` in `instrumentation.ts` for Next.js/Vercel deployments, or any other OTel Node SDK setup. Traccia does not (and cannot) supply this for you.

**Wiring the bridge processor** depends on which of those two you already have:

- **If traccia's own `Traccia.init()` is the only OTel setup in your process** (no separate `@vercel/otel`/NodeSDK registration), the bridge is registered automatically — nothing further to do, gated by the `vercelAi` config flag (default `true`).
- **If you already register your own provider** (e.g. `@vercel/otel`), you must pass traccia's processor into it yourself. OpenTelemetry JS SDK v2.x removed the ability to attach a span processor to a provider after it's constructed, so there is no way for traccia to inject itself after the fact — this is a hard constraint of the OTel SDK, not a traccia limitation:
  ```typescript
  // instrumentation.ts
  import { registerOTel } from '@vercel/otel';
  import { VercelAiSpanProcessor, getTracerProvider } from '@traccia/sdk';

  export function register() {
    registerOTel({
      spanProcessors: [new VercelAiSpanProcessor({ tracerProvider: getTracerProvider() })],
    });
  }
  ```
  Call `Traccia.init()` elsewhere as usual (it detects the already-registered provider and skips creating its own).

Once wired, spans map onto `llm.model`, `llm.vendor`, `llm.usage.*`, `llm.prompt`/`llm.completion` (when `recordInputs`/`recordOutputs` are left enabled), and flow through the same cost/token/guardrail pipeline as every other vendor — `llm.cost.usd` is computed automatically once `llm.model` and `llm.vendor` are populated, no extra configuration needed. `ai.toolCall` spans pass through as `span.type: 'TOOL'` with their parent/child relationship to the generation span intact.

**Known limitation:** as of early 2026 there's a confirmed upstream bug ([vercel/ai#12801](https://github.com/vercel/ai/issues/12801)) where `generateText`/`generateObject` spans only emit the deprecated `ai.usage.promptTokens`/`completionTokens` attributes, not the newer `inputTokens`/`outputTokens`/`totalTokens`/`reasoningTokens`/`cachedInputTokens` ones. `streamText` is unaffected and emits the full set. Traccia's processor reads both old and new names and prefers the new ones when present, but reasoning-token and cached-token usage will be missing for `generateText`/`generateObject` calls until Vercel ships a fix.

---

## Configuration

### Configuration File

Create a `traccia.toml` file in your project root using the CLI:

```bash
npx traccia-ts config init
```

This creates a template config file with the following structure:

```toml
[tracing]
# Endpoint URL for OTLP trace ingestion (Traccia platform default)
endpoint = "https://api.traccia.ai/v2/traces"

# Flush interval for batching spans (in ms)
flush_interval = 5000

# Maximum size of span batch before forced flush
batch_size = 512

[agent]
# Name of the agent emitting traces
name = "my-typescript-agent"

# Type of the agent (e.g., 'workflow', 'llm', 'retriever')
type = "workflow"

# Environment (e.g., 'development', 'staging', 'production')
env = "development"

# Project this agent belongs to
project = "my-default-project"

[integrations]
# Enable/disable specific integrations
langchain = true
openai = true
gemini = true
```

### Environment Variables

Configuration can also be provided via standard environment variables:

- `TRACCIA_API_KEY`: API Key for ingestion authentication.
- `TRACCIA_ENDPOINT`: The OTLP endpoint (default: `https://api.traccia.ai/v2/traces`).
- `TRACCIA_AGENT_NAME`: The name of the agent tracing execution.
- `TRACCIA_ENV`: The environment (e.g., `development`, `production`).

---

## Advanced Usage

### Custom Traces and Attributes

You can manually trace components and add custom business metrics to spans:

```typescript
import { trace } from '@opentelemetry/api';
import { observe } from '@traccia/sdk';

class DataPipeline {
  @observe({ type: 'retriever', name: 'fetch_user_data' })
  async fetchData(userId: string) {
    const activeSpan = trace.getActiveSpan();
    
    // Add custom business metrics
    activeSpan?.setAttribute('app.user.id', userId);
    activeSpan?.setAttribute('db.query.latency', 45);
    
    return { id: userId, status: 'active' };
  }
}
```

### Stopping the SDK

To ensure all queued telemetry data is successfully flushed to the backend before the process exits, invoke `stopTracing()`:

```typescript
import { stopTracing } from '@traccia/sdk';

// Flush buffered spans and shut down the provider safely
await stopTracing();
```

### `evaluate()` options

`evaluate()` is async and takes one options object. Also available as `Traccia.evaluate`.

| Option | Notes |
|--------|--------|
| `name` | Experiment name (required) |
| `data` | Dataset name/UUID, or inline rows `{ input, expected, metadata }` (`expected_output` aliases `expected`) |
| `task` | `(input) => output`. Always receives `input` only. Async is awaited |
| `scorers` | Builtin ids `exact_match`, `contains`, `json_valid`; platform names/ids; and/or functions |
| `prompt` | Optional prompt name for version ids and cell label (otherwise `Task`) |
| `maxConcurrency` | Parallel workers (default 10) |
| `persist` | Create an experiment (default `true`) |
| `providerKeys` | BYO keys for platform LLM-as-judge |
| `progress` | Print `N/M` to stderr (default `true`) |

Returns `EvaluateResult` with `rows`, `aggregates`, `summary()`, `url`, `experimentId`, `datasetId`, `errors`, `persistError`. Empty data, bad config, and dataset/scorer API failures throw `EvaluateError`. Full reference: [Evaluate in the SDK](https://traccia.ai/docs/sdk/evaluate).

---

## Governance

### `observe()` vs `govern()`

| API | Purpose | Requires Traccia platform |
|-----|---------|----------------------------|
| `observe()` | Observability only | No |
| `govern()` | Observability + runtime policy enforcement | **Yes** |

`govern()` calls the Traccia agent-status API before each invocation. Tracing-only or self-hosted users should use `observe()`.

Policy URLs are derived from your tracing endpoint automatically — no `[governance]` section needed unless you use custom endpoints.

```typescript
import { Traccia, govern, AgentBlockedError } from '@traccia/sdk';

await Traccia.init({ apiKey: '...', endpoint: 'https://api.traccia.ai/v2/traces' });

const runAgent = govern({
  agentId: 'my-agent',
  failOpen: false,
  name: 'run_agent',
})(async (prompt: string) => {
  return callLlm(prompt);
});
```

**Advanced (optional):** override endpoints in `traccia.toml`:

```toml
[governance]
status_check_endpoint = "https://custom.example/agents/{agent_id}/status"
post_block_endpoint = "https://custom.example/agents/{agent_id}/blocks"
status_cache_ttl_seconds = 120
```

### Transparency — `disclosure()`

Record EU AI Act Art. 50 transparency evidence on the active span when your UI shows an AI disclosure:

```typescript
import { disclosure } from '@traccia/sdk';

disclosure({ channel: 'ui', disclosedToUser: true });
```

### HIPAA-oriented init

```ts
init({
  compliance: { frameworks: ['hipaa'] },
  redactPii: true, // recommended; defaults on when hipaa is in frameworks unless set false
});
```

Soft warnings only — Traccia does not block PHI. See [HIPAA docs](https://traccia.ai/docs/compliance/hipaa) and the [Trust Center](https://traccia.ai/trust-center). No signed BAA yet — contact [support@traccia.ai](mailto:support@traccia.ai).

---

## License

This project is licensed under the MIT License. See the [LICENSE](./LICENSE) file for details.
