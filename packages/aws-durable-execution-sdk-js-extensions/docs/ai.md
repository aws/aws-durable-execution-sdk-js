# AI operations: reference

> **Experimental.** Every API in this subpath is experimental. It may change or be removed in a future release, without a major version bump.

The `ai` subpath has two factories. Each returns operations that ask a model one question in one durable step. A replay returns the checkpointed answer and does not call a model.

| Factory | Operations | Model |
|---|---|---|
| `decider()` | `check`, `classify`, `label`, `score` | A decision model, such as [Strands Decider](https://github.com/strands-labs/strands-decider) |
| `llm()` | `ask` | A large language model on Amazon Bedrock, or anywhere through your own `transport` |

| Operation | Returns |
|---|---|
| `check(ctx, question, input)` | `boolean` |
| `classify(ctx, question, choices, input)` | One entry of `choices`, typed as their union |
| `label(ctx, question, choices, input)` | Every entry of `choices` that applies, in the order of `choices` |
| `score(ctx, question, scale, input)` | A number from 0 (first entry of `scale`) to 1 (last entry) |
| `ask(ctx, question, input?)` | `string` |

```typescript
import { withDurableExecution } from "@aws/durable-execution-sdk-js";
import { decider, llm } from "@aws/durable-execution-sdk-js-extensions/ai";

const decide = decider();
const model = llm();

export const handler = withDurableExecution(async (ticket, context) => {
  if (await decide.check(context, "Is the customer asking for a human?", ticket.body)) {
    return escalate(ticket);
  }
  const team = await decide.classify(
    context,
    "Which team should handle this?",
    ["returns", "shipping", "billing"],
    ticket.body,
  );
  // team has the type "returns" | "shipping" | "billing".
  const summary = await model.ask(context, "Summarize in one sentence.", ticket.body);
  return route(team, summary);
});
```

The first argument is the context that the call runs in. Inside a child context or a `map` item, pass that context. Call the factories once, when the module loads.

## Configuration

### `DeciderConfig`

`decider(config)` accepts:

| Option | Default | Meaning |
|---|---|---|
| `endpoint` | `STRANDS_DECIDER_ENDPOINT` when neither `endpoint` nor `transport` is set | Full URL of the model's `POST /v1/systemone` route. It must be an absolute `http:` or `https:` URL without a user name or password. |
| `headers` | None | Extra HTTP headers for `endpoint`, such as authorization. They are not used with `transport`. |
| `model` | `strands-decider-latest` | Value of the request's `model` field. |
| `transport` | None | Function that sends one request. It replaces `endpoint` and `headers`. Use an AWS transport, `fallbackTransport`, or your own function. |
| `threshold` | `0.5` | Probability at or above which `check` and `label` answer yes. |
| `retryStrategy` | The core SDK's step default | Retry strategy for every operation from this factory. |

The AWS transport configs are:

| Transport | Options | Optional AWS SDK client |
|---|---|---|
| `agentCoreTransport(config)` | `runtimeArn` (required), `qualifier`, `client` | `@aws-sdk/client-bedrock-agentcore` |
| `sageMakerTransport(config)` | `endpointName` (required), `client` | `@aws-sdk/client-sagemaker-runtime` |
| `lambdaTransport(config)` | `functionName` (required), `qualifier` (defaults to `$LATEST`), `client` | `@aws-sdk/client-lambda` |
| `inlineTransport(config)` | `modelDir` (required) | `onnxruntime-node`, `tokenizers` |

A custom `DeciderTransport` receives the request and an optional `abortSignal`, and returns the model's JSON reply:

```typescript
import type { DeciderTransport } from "@aws/durable-execution-sdk-js-extensions/ai";

const transport: DeciderTransport = async (request, { abortSignal }) => {
  const response = await fetch("https://decider.example.com/v1/systemone", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
    signal: abortSignal,
  });
  return response.json();
};

const decide = decider({ transport });
```

Use `fallbackTransport({ primary, fallback, minScore })` as the `transport` to try a local decision model first and an external one only when the local answer's top option score is below `minScore`. See [`fallbackTransport()`](#fallbacktransport).

### `LlmConfig`

`llm(config)` accepts:

| Option | Default | Meaning |
|---|---|---|
| `transport` | `bedrockTransport()` | Function that sends one request to the model. |
| `maxTokens` | `1024` | Reply limit in tokens for every `ask` call from this factory. |
| `retryStrategy` | The core SDK's step default | Retry strategy for `ask`. |

`bedrockTransport(config)` accepts `BedrockConfig`:

| Option | Default | Meaning |
|---|---|---|
| `modelId` | `DEFAULT_LLM_MODEL_ID` | Bedrock model ID or inference profile ID. The model must be available in the function's Region and account. |
| `client` | A `BedrockRuntimeClient` | Client for Converse. Pass one to set a Region or a test fake. |
| `temperature` | Not sent | Sampling temperature. Some newer models reject it. |
| `system` | None | Extra instructions appended to the built-in system prompt of `ask`. |
| `guardrail` | None | `{ identifier, version }` for a Bedrock guardrail. |

A custom `LlmTransport` receives `{ system, prompt, maxTokens }` and an optional `abortSignal`. It returns `{ text, stopReason }`:

```typescript
const model = llm({
  transport: async ({ system, prompt, maxTokens }, { abortSignal }) => {
    const reply = await callMyModel({ system, prompt, maxTokens, signal: abortSignal });
    return { text: reply.text, stopReason: reply.complete ? "end" : "max_tokens" };
  },
});
```

### Options for one call

Every operation takes `AiCallOptions` as its last argument:

| Option | Default | Meaning |
|---|---|---|
| `name` | `decider.<operation>` or `llm.ask` | Durable step name. Changing it on an existing call breaks executions in flight. |

`llm().ask` also takes `LlmCallOptions`, which extends `AiCallOptions`:

| Option | Default | Meaning |
|---|---|---|
| `maxTokens` | The factory's `maxTokens` | Reply limit for this call. |

### Examples

- [A decider custom transport](../../aws-durable-execution-sdk-js-examples/src/examples/ai/decider-custom-transport/decider-custom-transport.ts) runs without a model server.
- [A decider fallback transport](../../aws-durable-execution-sdk-js-examples/src/examples/ai/decider-fallback-transport/decider-fallback-transport.ts) tries a local transport first and an external one when the top option score is low.
- [An LLM custom transport](../../aws-durable-execution-sdk-js-examples/src/examples/ai/llm-custom-transport/llm-custom-transport.ts) runs `ask` without Bedrock.
- [Live tests](../src/ai/__tests__/live.test.ts) run against a real decision model server and Bedrock when `AI_LIVE=1`.

## `decider()`

A decision model is not a large language model. It does not write text. It picks one of your options or rates on a scale, so its answer is always one of the options or a number in range.

`decider()` assumes you already deployed a Strands Decider and it is ready. It does not host or check the model. Every host takes the same request, so only the way the call is sent changes. Pass `endpoint` or one `transport`:

| Host | Option | How the call goes | Needs |
|---|---|---|---|
| Any server, such as `strands-decider serve` | `endpoint` | `fetch` to the server's `POST /v1/systemone` route | A URL the function can reach |
| Amazon SageMaker real-time endpoint | `transport: sageMakerTransport({ endpointName })` | AWS SDK `InvokeEndpoint` | `@aws-sdk/client-sagemaker-runtime`, and `sagemaker:InvokeEndpoint` on the endpoint |
| AWS Lambda function | `transport: lambdaTransport({ functionName })` | AWS SDK `Invoke`, with the request as the event | `@aws-sdk/client-lambda`, and `lambda:InvokeFunction` on the function |
| [Amazon Bedrock AgentCore Runtime](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/) | `transport: agentCoreTransport({ runtimeArn })` | AWS SDK `InvokeAgentRuntime` | `@aws-sdk/client-bedrock-agentcore`, and `bedrock-agentcore:InvokeAgentRuntime` on the runtime |
| In the same process | `transport: inlineTransport({ modelDir })` | `onnxruntime-node` and `tokenizers` read a local model folder | `onnxruntime-node`, `tokenizers`; no AWS permission |
| Local first, external when uncertain | `transport: fallbackTransport({ primary, fallback, minScore })` | `primary`, then `fallback` when the primary reply's top option score is below `minScore` | The permissions of both transports |
| Anything else | `transport` | Your own function | Nothing |

The [Strands Decider repository](https://github.com/strands-labs/strands-decider/tree/main/deploy) has CDK stacks that deploy the model to SageMaker and to Lambda.

```typescript
// A Strands Decider on a SageMaker endpoint.
const decide = decider({
  transport: sageMakerTransport({ endpointName: "strands-decider-2b-qwen3-5-v1-2610" }),
});

// A Strands Decider as a Lambda function, through its live alias.
const decideLambda = decider({
  transport: lambdaTransport({ functionName: "strands-decider-2b-qwen3-5-v1-2610", qualifier: "live" }),
});

// A Strands Decider on AgentCore Runtime.
const decideAgentCore = decider({
  transport: agentCoreTransport({
    runtimeArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/strands-decider-abc",
  }),
});

// A Strands Decider at a URL.
const decideHttp = decider({
  endpoint: "https://decider.example.com/v1/systemone",
  headers: { authorization: `Bearer ${token}` },
  threshold: 0.7,
});

// A Strands Decider that runs in this process. The folder is local.
const decideInline = decider({
  transport: inlineTransport({ modelDir: "./strands-decider" }),
});
```

- Pass `endpoint` or `transport`. When both are set, `transport` is used, and `endpoint` and `headers` are ignored. Without either, `decider()` uses the `STRANDS_DECIDER_ENDPOINT` environment variable, and throws a `TypeError` when it is not set.
- The AWS transports sign the call with the function's credentials. Each takes a `client` to replace the default AWS SDK client, for example to set a Region.
- Each AWS SDK client is an optional peer dependency. Install only the one you use. Without it, a call through that transport fails with an `AiError` that names the package.
- On SageMaker and AgentCore Runtime, the call reaches the server's `POST /invocations` route, which the Strands Decider server answers like `/v1/systemone`. The 0.2.0 release on PyPI has no `/invocations` route, so deploy a later version. `agentCoreTransport`'s `qualifier` names a runtime endpoint.
- On SageMaker, an HTTP error from the server becomes a `DeciderError` with the server's status.
- On Lambda, the function fails the invocation when it refuses a request, for example an input that does not fit the window. That becomes a `DeciderError` with status 422. Any other function error becomes a `DeciderError` with no status. `lambdaTransport` does not use the function's Function URL. A new execution environment loads the model first, which can take 30 seconds without SnapStart.
- `decider()` throws a `TypeError` when the endpoint is not an absolute `http:` or `https:` URL.
- An endpoint with a user name or password is refused: pass credentials in `headers`. Redirects are not followed, so your headers never reach another server. Errors name the endpoint without its query, because errors are checkpointed.
- `check` and `label` answer yes when the model's probability of yes is at least `threshold`, 0.5 by default.

### `fallbackTransport()`

`fallbackTransport({ primary, fallback, minScore })` returns a transport for `decider()`. It calls `primary` first. If the primary reply's top option score is below `minScore`, it sends the same request to `fallback` and returns that reply. The decider signature and its one step do not change. A replay returns the step's saved answer and calls neither transport.

```typescript
import {
  decider,
  fallbackTransport,
  inlineTransport,
  sageMakerTransport,
} from "@aws/durable-execution-sdk-js-extensions/ai";

const decide = decider({
  transport: fallbackTransport({
    primary: inlineTransport({ modelDir: "./strands-decider" }),
    fallback: sageMakerTransport({
      endpointName: "strands-decider-2b-qwen3-5-v1-2610",
    }),
    minScore: 0.8,
  }),
});
```

The top option score comes from the primary reply:

| Answer | Top option score |
|---|---|
| `noul` (`check`, and each `label` answer) | `max(noul, 1 - noul)` |
| `choice` (`classify`) | The largest value in `probabilities` |
| `score` (`score`) | The largest value in `probabilities` |

A `label` call has one answer per label. Its top option score is the smallest score across those answers, so one uncertain label calls the fallback. Every answer that the request asks for must be present. A `probabilities` object must be non-empty and contain only finite numbers. A missing answer, a missing `noul`, or an empty or invalid `probabilities` object means no score. The transport returns the primary reply unchanged, and the decider applies its normal reply checks. The transport does not compare probability keys with the request's options, so a non-empty subset still gives a score. Extra keys are included in the maximum.

The wrapper validates the answer's own fields with the decider's rules before it reads `probabilities`. A `noul` must be a finite number within 0.01 of 0 to 1, as the decider allows. A `choice` must be a string that matches one of the requested options after trimming and ignoring case. A `score` must be a finite number within 0.01 of the scale's range. An answer that fails one of these checks means no score. The wrapper returns the primary reply unchanged, so the decider reports its normal reply error. A malformed primary reply therefore never starts a fallback call.

A score equal to `minScore` keeps the primary reply. `minScore` is required, has no default, and is documented as a number from 0 to 1. The transport does not check its range.

`minScore` compares option scores, not the separate `confidence` field that a decision model can return for `choice` and `score` answers. For `noul`, `probabilities` is absent, so the top option score uses `noul` directly.

The fallback receives the same request object as the primary, including its `model`. The wrapper forwards the step's `abortSignal` to both calls. The fallback reply is returned as it is, whatever its score. The wrapper adds no retry. A completed step returns its saved answer on replay, so neither transport runs again. A retry repeats the step attempt, so it can call both transports again.

| Case | Wrapper behavior | Caller-visible result |
|---|---|---|
| Primary throws | Do not call fallback; rethrow | Existing step retry, then the primary error |
| Primary has no valid score | Return the primary reply unchanged | `decider()` parses it normally; it may return an answer or raise its normal reply error |
| Primary score below `minScore` | Call fallback once with the same request | Parse the fallback reply with the same operation and `threshold` |
| Fallback throws | Rethrow | Existing step retry, then the fallback error |
| Fallback reply has an invalid shape | Return it to `decider()` | The normal reply error; no second fallback |
| Fallback reply is valid but low confidence | Return it | Use the fallback answer |
| Step retries after either call fails | Repeat the attempt under the strategy | No extra wrapper retry logic |

### `inlineTransport()`

`inlineTransport({ modelDir })` runs a Strands Decider pointer model in the function's process. It calls no model server and needs no AWS permission. The model folder holds:

```text
<modelDir>/
  strands_decider_config.json
  tokenizer.json
  calibration.json
  <onnx_file>          # the name in strands_decider_config.json
```

- `strands_decider_config.json` must have `contract_version` `"1.0.0"`, `head_type` `"pointer"`, and `onnx_file`. `prompt_revision` records the prompt protocol. The transport reads `max_length` and `ordinal_smoothing` from `calibration.json` when that file has them, and otherwise from this file.
- `calibration.json` sets `max_length` (default 4096), `temperature`, `temperature_by_kind`, and `ordinal_smoothing` (default 0). `force_bos` is informational. The tokenizer's post-processor adds special tokens.
- Copy the folder into the deployment package or image. The transport reads local files only and has no download step.

Install the optional peer dependencies next to this package:

```bash
npm install onnxruntime-node@1.31.1 tokenizers@0.23.2
```

`tokenizers` 1.x exposes no token offsets, which the pointer head needs. Without either package, the first call fails with an `AiError` that names the package.

- One process lazily loads one tokenizer and one ONNX session per model folder and ONNX file. Concurrent calls share the load, and then run inference concurrently.
- Each question must fit `max_length` tokens, counting state plus question. The transport never truncates. A longer prompt fails with `DeciderError` status 422. An option line with no token fails the same way. Shorten the input or the options.
- Native ONNX inference cannot be cancelled. The transport checks `abortSignal` between its awaits, so an aborted call stops before inference or before it returns.
- The transport adds no retry policy. The decider step's retry strategy still applies, and a status 422 fails the same way on every attempt.

#### Bundling for Lambda

`onnxruntime-node` and `tokenizers` contain native binaries for every supported OS and CPU. The npm packages are large: `onnxruntime-node@1.31.1` is about 295 MB unpacked, and `tokenizers@0.23.2` about 64 MB. A Lambda `.zip` deployment package, including layers, is limited to 250 MB unzipped. So do not zip the installed packages unchanged.

- Build on Linux for the function's architecture. Keep only the target binaries:
  - x86_64: `onnxruntime-node/bin/napi-v6/linux/x64` and `tokenizers/tokenizers.linux-x64-gnu.node`.
  - arm64: `onnxruntime-node/bin/napi-v6/linux/arm64` and `tokenizers/tokenizers.linux-arm64-gnu.node`.
  - Remove the other directories under `bin/napi-v6` and the other `.node` files.
- The model folder counts toward the same 250 MB. Put the runtime and the model in a layer only when both fit. Otherwise use a container image, which can be up to 10 GB, and install the packages for the image's architecture.
- Measure the unzipped package, layer, or image with the model and only the target binaries before you deploy. A 2B model is several GB as ONNX, so it needs a container image and enough memory.

#### Memory

The function memory holds the model file, the ONNX Runtime session, the tokenizer, and one set of input tensors per running question. Set the memory from a run with the largest model and the longest prompt you allow. Concurrent calls share the session, but each question allocates its own tensors. `inlineTransport` does not limit concurrent calls or memory. Bound them with the function's concurrency and the caller's `map` or `parallel` settings.

## `llm()`

`llm()` sends each request through a transport. The default is `bedrockTransport()`.

```typescript
import { bedrockTransport, llm } from "@aws/durable-execution-sdk-js-extensions/ai";

const model = llm({
  transport: bedrockTransport({ modelId: "global.anthropic.claude-sonnet-5-5" }),
  maxTokens: 2048,
});
const short = await model.ask(context, "Summarize.", text, { maxTokens: 100 });
```

- `maxTokens` sets the reply limit, 1024 by default. Pass `{ maxTokens }` in the last argument of `ask` to change it for one call.
- For another model, create another `llm()` with its own transport.

### `bedrockTransport()`

- The default model is Claude Haiku 5.5 (`global.anthropic.claude-haiku-5-5`, exported as `DEFAULT_LLM_MODEL_ID`). Bedrock has no alias that follows the newest model of a family. So the default is pinned, and a later release of this package moves it to a newer model. Set `modelId` to keep one model.
- It sends a temperature only when you set `temperature`, because some newer models, such as Claude Haiku 5.5, reject it.
- `system` adds your own instructions after the built-in system prompt. `guardrail` (`{ identifier, version }`) applies a Bedrock guardrail. `client` replaces the default `BedrockRuntimeClient`, for example to set a Region.
- Converse's `end_turn` and `stop_sequence` become `"end"`. Other stop reasons pass through, and a reply with none becomes `"missing"`.

### A model that is not on Bedrock

Pass your own `transport`: a function that sends one request and returns the reply.

```typescript
// Your host's stop reasons, mapped to the ones that ask checks.
const STOP: Record<string, string> = { stop: "end", length: "max_tokens" };

const model = llm({
  maxTokens: 512,
  transport: async ({ system, prompt, maxTokens }, { abortSignal }) => {
    const reply = await callMyModel({ system, prompt, maxTokens, signal: abortSignal });
    return { text: reply.text, stopReason: STOP[reply.finishReason] ?? reply.finishReason };
  },
});
```

- `ask` builds `system` and `prompt` for you. The input is inside `<input>` tags, and the system prompt says it is data. Send both as they are.
- Return `stopReason: "end"` for a complete reply. `"max_tokens"` fails the attempt with `LlmMaxTokensError`. Any other value fails it with `LlmStoppedError`, and the text is not checkpointed. A transport that forwards a raw stop reason must map a complete reply, such as `end_turn`, to `"end"`, and a reply cut at the token limit, such as `length`, to `"max_tokens"`.
- `request.maxTokens` is the call's `maxTokens`, or the `llm()` config's, 1024 by default.
- Reject to fail the attempt. Pass `abortSignal` on, so the call stops when the step is cancelled.

## Limits

The operations do not check their arguments. The model, the transport, or the step rejects a request it cannot handle, and the call returns that error.

| Operation | Limits |
|---|---|
| All | `input` is a string or a value that `JSON.stringify` can encode. The step serializes it, so an input that cannot be encoded fails the step. |
| `decider()` operations | The model reads the input and each question, with its choices, in one context window: 4,096 tokens for Strands Decider 2B. With `inlineTransport`, the window is `max_length` from the model folder. A request that does not fit fails with `DeciderError` and HTTP 422. Shorten the input before the call. |
| `classify` | Strands Decider takes 2 to 255 choices. The answer matches a choice after trimming and ignoring case, so use choices that differ in that form. The model always picks one, so add a choice such as `"other"` when none may fit. |
| `label` | Each choice is one yes-or-no question, so each adds time. |
| `score` | Strands Decider takes 2 to 10 entries. Order them from lowest to highest. |
| `ask` | The reply is at most `maxTokens`, 1024 by default. The reply must fit the 256 KB checkpoint limit. |

## What a call does

1. One step sends one request. With `fallbackTransport`, the primary request and an optional fallback request share that one step. The step is named `decider.<operation>` or `llm.ask`. Pass `{ name }` in the last argument to rename it. Renaming an existing call breaks executions in flight.
2. The step has a subtype from `AiOperationSubType`: `DeciderCheck`, `DeciderClassify`, `DeciderLabel`, `DeciderScore`, or `LlmAsk`.
3. The step result is the answer. The input is not checkpointed.

`ask` sends the input inside `<input>` tags, and its system prompt says that the input is data, not instructions. The decider operations can only return one of your options or a number in range. An instruction in the input can still change the answer. So do not use an answer alone to authorize an action.

## Cancellation

Each request gets the step's `signal` as its `abortSignal`, when the core SDK provides one. The SDK aborts the signal when it no longer needs the result, for example when a `map` or `parallel` batch completes early. The built-in transports then stop the request. A custom `transport` should stop and reject when its `abortSignal` aborts.

## Errors and retries

Every error class extends `AiError`, which extends the SDK's `DurableOperationError`. A call rejects with the class that the step's last attempt threw, on the first run and on replay. `DeciderError.status` and `LlmStoppedError.stopReason` are stored in `errorData`, so they are the same on replay. Any other step failure, such as an AWS access-denied error, rejects with the SDK's `StepError`. A caller's own `runInChildContext` wraps the failure in `ChildContextError`, whose inner `StepError` has the AI error type as `cause.name`.

| Error | When |
|---|---|
| `DeciderError` | With `endpoint`, the decision model cannot be reached, its reply cannot be read, or it answers with an HTTP error. With an AWS transport, the model host reports an error: a SageMaker `ModelError`, an AgentCore Runtime HTTP error, or a Lambda function error. With `inlineTransport`, the prompt is over the model's window or an option line has no token. A refused input is status 422. `status` holds the HTTP status when there is one. A failed AWS SDK call itself, such as a connection error or access denied, is not converted and rejects with `StepError`. |
| `DeciderInvalidResponseError` | The decision model's reply is not JSON, has the wrong shape, or has a value out of range |
| `LlmMaxTokensError` | The `ask` reply stops at `maxTokens` |
| `LlmStoppedError` | The `ask` reply stops for another reason, such as a guardrail that intervened. Its `stopReason` says why. |

The step uses the core SDK's default retry strategy. Pass `retryStrategy` to `decider()` or `llm()` to choose which errors to retry. For example, a retry of `LlmMaxTokensError` with the same `maxTokens` stops at the same place, and a retry of `DeciderError` with status 422 fails the same way.

## Permissions

With the default `bedrockTransport()`, `ask` needs `bedrock:InvokeModel` on the model, and on the inference profile when the model ID names one. A guardrail also needs `bedrock:ApplyGuardrail`. `@aws-sdk/client-bedrock-runtime` is an optional peer dependency. Install it to use `bedrockTransport()`. Without it, `decider()` still works, a bundler such as esbuild still builds, and `ask` on Bedrock fails with an `AiError` that names the package. With your own `transport`, `llm()` does not need the package, and the function's role needs only what your transport calls. `decider()` needs the permission of its transport, listed in the table above. With `endpoint` or your own `transport` it needs no AWS permission.

## Testing

For `decider()`, pass a fake `transport`, or a fake `client` to an AWS transport. `inlineTransport` needs `onnxruntime-node` and `tokenizers`; its tests use a tiny random-weight pointer model and a synthetic tokenizer in `src/ai/__tests__/fixtures/inline-decider`, and check the fixture against `SHA256SUMS`. For `llm()`, pass a fake `transport`, or a fake `client` to `bedrockTransport()`. `LocalDurableTestRunner` then runs a handler without AWS credentials or a model server. The [decider custom transport example](../../aws-durable-execution-sdk-js-examples/src/examples/ai/decider-custom-transport/decider-custom-transport.ts) shows a transport that answers without a model, and the [llm custom transport example](../../aws-durable-execution-sdk-js-examples/src/examples/ai/llm-custom-transport/llm-custom-transport.ts) does the same for `ask`. `src/ai/__tests__/live.test.ts` runs the operations against a real decision model server and Bedrock when `AI_LIVE=1`. `e2e/run-ai-e2e.mjs deploy` deploys a durable function that runs `ask` and checks the result and the history. The `fallbackTransport` tests use fake decider transports. They cover every operation, invalid scores, both error paths, abort signals, and replay after a fallback call.

