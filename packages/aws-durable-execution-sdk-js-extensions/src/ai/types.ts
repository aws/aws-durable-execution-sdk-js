import type {
  DurableContext,
  DurablePromise,
  RetryDecision,
} from "@aws/durable-execution-sdk-js";

/**
 * The input of an operation: a string, or a JSON-serializable value. The
 * operation serializes a non-string input with `JSON.stringify`, inside the
 * step. A value that `JSON.stringify` cannot encode, such as a `BigInt` or a
 * circular object, fails the step.
 *
 * @public
 *
 * @experimental This type is experimental and may be changed or removed in future releases.
 */
export type AiInput = unknown;

/**
 * A step retry strategy.
 *
 * @public
 *
 * @experimental This type is experimental and may be changed or removed in future releases.
 */
export type AiRetryStrategy = (
  error: Error,
  attemptCount: number,
) => RetryDecision;

/**
 * Options of one call.
 *
 * @public
 *
 * @experimental This interface is experimental and may be changed or removed in future releases.
 */
export interface AiCallOptions {
  /**
   * The step name. The default is `decider.<operation>` or `llm.ask`. Replay
   * compares the name with the checkpoint. So adding or changing a name on an
   * existing call breaks executions in flight.
   */
  name?: string;
}

// ---------------------------------------------------------------- decider

/**
 * A request to a decision model, in the format of its `POST /v1/systemone`
 * route.
 *
 * @public
 *
 * @experimental This interface is experimental and may be changed or removed in future releases.
 */
export interface DeciderRequest {
  model: string;
  state: unknown;
  questions: Record<string, unknown>;
}

/**
 * Sends one request to a decision model and returns its JSON reply.
 * `agentCoreTransport`, `sageMakerTransport`, and `lambdaTransport` return
 * one. Write your own to reach a model another way.
 *
 * @remarks
 * `abortSignal` is the step's `signal`, when the core SDK provides one. The
 * SDK aborts it when it no longer needs the result, for example when a `map`
 * or `parallel` batch completes early. A transport should stop and reject
 * when it aborts.
 *
 * @public
 *
 * @experimental This type is experimental and may be changed or removed in future releases.
 */
export type DeciderTransport = (
  request: DeciderRequest,
  options: { abortSignal?: AbortSignal },
) => Promise<unknown>;

/**
 * The part of an AWS SDK client that the decider transports use: its `send`
 * method. Pass a fake in a test, or your own client to set a Region.
 *
 * @public
 *
 * @experimental This interface is experimental and may be changed or removed in future releases.
 */
export interface AwsSdkClient {
  send(
    command: unknown,
    options?: { abortSignal?: AbortSignal },
  ): Promise<unknown>;
}

/**
 * A Strands Decider deployed on Amazon Bedrock AgentCore Runtime.
 *
 * @public
 *
 * @experimental This interface is experimental and may be changed or removed in future releases.
 */
export interface AgentCoreConfig {
  /** The ARN of the AgentCore Runtime that serves the model. */
  runtimeArn: string;
  /** The runtime endpoint name. The default is the runtime's default endpoint. */
  qualifier?: string;
  /** A `BedrockAgentCoreClient`. The default client uses the function's Region and credentials. */
  client?: AwsSdkClient;
}

/**
 * A Strands Decider deployed on an Amazon SageMaker real-time endpoint.
 *
 * @public
 *
 * @experimental This interface is experimental and may be changed or removed in future releases.
 */
export interface SageMakerConfig {
  /** The name of the SageMaker endpoint that serves the model. */
  endpointName: string;
  /** A `SageMakerRuntimeClient`. The default client uses the function's Region and credentials. */
  client?: AwsSdkClient;
}

/**
 * A Strands Decider deployed as an AWS Lambda function.
 *
 * @public
 *
 * @experimental This interface is experimental and may be changed or removed in future releases.
 */
export interface LambdaConfig {
  /** The name or ARN of the function that serves the model. */
  functionName: string;
  /** The version or alias to invoke, such as `live`. The default is `$LATEST`. */
  qualifier?: string;
  /** A `LambdaClient`. The default client uses the function's Region and credentials. */
  client?: AwsSdkClient;
}

/**
 * The configuration of {@link decider}.
 *
 * @public
 *
 * @experimental This interface is experimental and may be changed or removed in future releases.
 */
export interface DeciderConfig {
  /**
   * The full URL of the model's `POST /v1/systemone` route, such as
   * `http://127.0.0.1:8000/v1/systemone`. The default is the
   * `STRANDS_DECIDER_ENDPOINT` environment variable. It must not contain a
   * user name or password: pass credentials in `headers`.
   */
  endpoint?: string;
  /**
   * Extra HTTP headers for `endpoint`, such as an authorization header. They
   * are not used with `transport`.
   */
  headers?: Record<string, string>;
  /** The value of the request's `model` field. The default is `strands-decider-latest`. */
  model?: string;
  /**
   * The function that sends the request, such as one that
   * `agentCoreTransport`, `sageMakerTransport`, or `lambdaTransport` returns.
   * When it is set, `endpoint` and `headers` are not used.
   */
  transport?: DeciderTransport;
  /**
   * The probability at or above which `check` and `label` answer yes. The
   * default is 0.5.
   */
  threshold?: number;
  /** The step retry strategy. The default is the core SDK's step default. */
  retryStrategy?: AiRetryStrategy;
}

/**
 * The four operations that {@link decider} returns. Each one is one durable
 * step, and each one takes the context first.
 *
 * @remarks
 * - `input` is a string or a value that `JSON.stringify` can encode.
 * - The decision model reads the input and each question, with its choices,
 *   in one context window: 4,096 tokens for Strands Decider 2B. A request
 *   that does not fit fails with `DeciderError` and HTTP 422. Shorten the
 *   input before the call.
 * - The operations do not check their arguments. The model or the transport
 *   rejects a request it cannot answer.
 * - A decision model that cannot be reached, or answers with an HTTP error,
 *   fails the attempt with `DeciderError`. Redirects are not followed.
 * - A failed call rejects with the error of the step's last attempt. The
 *   step retries with the core SDK's default strategy, or with
 *   `retryStrategy` when it is set.
 * - The answer is the step result, so a replay returns it without calling the
 *   model.
 *
 * @public
 *
 * @experimental This interface is experimental and may be changed or removed in future releases.
 */
export interface Decider {
  /**
   * Answers a yes-or-no question.
   *
   * @remarks
   * Limits:
   *
   * - Phrase the question so that yes is `true`.
   * - The answer is `true` when the model's probability of yes is at least
   *   `threshold`, 0.5 by default.
   *
   * @param context - The context to create the step in.
   * @param question - A yes-or-no question.
   * @param input - The text or data that the question is about.
   * @param options - The step name.
   */
  check(
    context: DurableContext,
    question: string,
    input: AiInput,
    options?: AiCallOptions,
  ): DurablePromise<boolean>;

  /**
   * Returns exactly one of the choices, in the caller's spelling. TypeScript
   * types the result as the union of the choices.
   *
   * @remarks
   * Limits:
   *
   * - Strands Decider takes 2 to 255 choices.
   * - The answer matches a choice after trimming whitespace and ignoring
   *   case. So use choices that differ in that form.
   * - The model always picks a choice. Add a choice such as `"other"` when
   *   none may fit.
   * - Every choice counts toward the model's context window.
   *
   * @param context - The context to create the step in.
   * @param question - The question that the choices answer.
   * @param choices - The possible answers.
   * @param input - The text or data that the question is about.
   * @param options - The step name.
   */
  classify<const T extends readonly string[]>(
    context: DurableContext,
    question: string,
    choices: T,
    input: AiInput,
    options?: AiCallOptions,
  ): DurablePromise<T[number]>;

  /**
   * Returns every choice that applies, in the order of `choices`. The result
   * can be empty.
   *
   * @remarks
   * Limits:
   *
   * - Each choice is one yes-or-no question to the decision model. The model
   *   reads the input once, but each choice adds time. So keep the list
   *   short.
   * - A choice applies when the model's probability of yes is at least
   *   `threshold`, 0.5 by default.
   *
   * @param context - The context to create the step in.
   * @param question - The question that the choices answer.
   * @param choices - The labels to test.
   * @param input - The text or data that the question is about.
   * @param options - The step name.
   */
  label<const T extends readonly string[]>(
    context: DurableContext,
    question: string,
    choices: T,
    input: AiInput,
    options?: AiCallOptions,
  ): DurablePromise<T[number][]>;

  /**
   * Returns a number from 0 to 1. The first entry of `scale` is 0, the last
   * entry is 1, and the entries between them are evenly spaced. The number can
   * fall between two entries.
   *
   * @remarks
   * Limits:
   *
   * - Strands Decider takes 2 to 10 entries.
   * - Order the entries from lowest to highest.
   *
   * @param context - The context to create the step in.
   * @param question - The question that the scale answers.
   * @param scale - The scale, from lowest to highest.
   * @param input - The text or data that the question is about.
   * @param options - The step name.
   */
  score(
    context: DurableContext,
    question: string,
    scale: readonly string[],
    input: AiInput,
    options?: AiCallOptions,
  ): DurablePromise<number>;
}

// ---------------------------------------------------------------- llm

/**
 * The part of `BedrockRuntimeClient` that `bedrockTransport` uses. Pass a fake in a test.
 *
 * @public
 *
 * @experimental This interface is experimental and may be changed or removed in future releases.
 */
export interface BedrockConverseClient {
  send(
    command: unknown,
    options?: { abortSignal?: AbortSignal },
  ): Promise<unknown>;
}

/**
 * Settings for a model on Amazon Bedrock, called through the Converse API.
 *
 * @public
 *
 * @experimental This interface is experimental and may be changed or removed in future releases.
 */
export interface BedrockConfig {
  /**
   * The model ID or inference profile ID. The default is
   * {@link DEFAULT_LLM_MODEL_ID}. The model must be available in the
   * function's Region and account.
   */
  modelId?: string;
  /** A `BedrockRuntimeClient`. The default client uses the function's Region and credentials. */
  client?: BedrockConverseClient;
  /**
   * The sampling temperature. It is sent only when set, because some newer
   * models, such as Claude Haiku 5.5, reject it.
   */
  temperature?: number;
  /** Extra instructions that `bedrockTransport` appends to the system prompt of `ask`. */
  system?: string;
  /** A guardrail that `bedrockTransport` passes to Converse. */
  guardrail?: { identifier: string; version: string };
}

/**
 * AWS credentials that {@link gatewayTransport} uses to sign a request.
 *
 * @public
 *
 * @experimental This interface is experimental and may be changed or removed in future releases.
 */
export interface GatewayCredential {
  /** The access key ID. */
  accessKeyId: string;
  /** The secret access key. */
  secretAccessKey: string;
  /** The session token, when the credentials are temporary. */
  sessionToken?: string;
}

/**
 * Returns AWS credentials for {@link gatewayTransport}. It may refresh them.
 *
 * @public
 *
 * @experimental This type is experimental and may be changed or removed in future releases.
 */
export type GatewayCredentialProvider = () => Promise<GatewayCredential>;

/**
 * Settings for a model behind Amazon Bedrock Gateway, called through the
 * Anthropic Messages API.
 *
 * @public
 *
 * @experimental This interface is experimental and may be changed or removed in future releases.
 */
export interface GatewayConfig {
  /**
   * The gateway's Anthropic base URL:
   * `https://bedrock-runtime.<region>.amazonaws.com/gateway/<gatewayId>/anthropic`.
   * The transport appends `/v1/messages`. Pass an endpoint with no query or
   * fragment, because the query is signed and can hold a secret.
   */
  endpoint: string;
  /**
   * A model name the gateway serves on Messages, such as an alias or a
   * system inference profile ID. A system inference profile ID needs
   * `allow_provider_model_passthrough: true` in the gateway's policy. The
   * default is {@link DEFAULT_LLM_MODEL_ID}. A bare model ID is refused.
   */
  model?: string;
  /**
   * The Region for SigV4. The default is the Region in the endpoint host,
   * then the `AWS_REGION` environment variable.
   */
  region?: string;
  /**
   * Extra HTTP headers. Set `authorization: Bearer <token>` or `x-api-key` to
   * use a bearer credential instead of SigV4. Do not set both a bearer
   * header and AWS credentials.
   */
  headers?: Record<string, string>;
  /**
   * An Amazon Bedrock API key or identity-provider token. The transport sends
   * it as `Authorization: Bearer <token>` and does not sign the request. It
   * wins over an `authorization` header.
   */
  bearerToken?: string;
  /**
   * AWS credentials, or a provider that returns them. The default is the AWS
   * SDK credential chain. This is used only when the request is not already
   * authenticated with a bearer header.
   */
  credentials?: GatewayCredential | GatewayCredentialProvider;
}

/**
 * One request that `ask` sends to a model.
 *
 * @remarks
 * `ask` builds both texts. `prompt` holds the question and the input, with
 * the input inside `<input>` tags, and `system` tells the model that the
 * input is data, not instructions. So a transport sends them as they are.
 *
 * @public
 *
 * @experimental This interface is experimental and may be changed or removed in future releases.
 */
export interface LlmRequest {
  /** The system prompt. */
  system: string;
  /** The user message: the question, and the input when the call has one. */
  prompt: string;
  /** The reply limit in tokens. */
  maxTokens: number;
}

/**
 * The model's reply to one {@link LlmRequest}.
 *
 * @public
 *
 * @experimental This interface is experimental and may be changed or removed in future releases.
 */
export interface LlmReply {
  /** The reply text. */
  text: string;
  /**
   * Why the model stopped. Only `"end"` means a complete reply, and `ask`
   * returns `text`. `"max_tokens"` fails the attempt with `LlmMaxTokensError`. Any
   * other value, such as `"content_filtered"`, fails the attempt with
   * `LlmStoppedError`, and `text` is not returned. Map your host's
   * token-limit reason, such as `length`, to `"max_tokens"`.
   */
  stopReason: string;
}

/**
 * Sends one request to a large language model and returns its reply.
 * `bedrockTransport` is one. Write your own for a model that is not on Amazon
 * Bedrock.
 *
 * @remarks
 * Reject with an error to fail the attempt. Pass `abortSignal` to the call,
 * so the call stops when the step is cancelled.
 *
 * @public
 *
 * @experimental This type is experimental and may be changed or removed in future releases.
 */
export type LlmTransport = (
  request: LlmRequest,
  options: { abortSignal?: AbortSignal },
) => Promise<LlmReply>;

/**
 * The configuration of {@link llm}.
 *
 * @public
 *
 * @experimental This interface is experimental and may be changed or removed in future releases.
 */
export interface LlmConfig {
  /**
   * The function that sends each request to the model. The default is
   * `bedrockTransport()`, {@link DEFAULT_LLM_MODEL_ID} on Amazon Bedrock.
   * Pass `bedrockTransport({ ... })` for another Bedrock model, or your own
   * function for a model elsewhere.
   */
  transport?: LlmTransport;
  /** The reply limit in tokens. The default is 1024. */
  maxTokens?: number;
  /** The step retry strategy. The default is the core SDK's step default. */
  retryStrategy?: AiRetryStrategy;
}

/**
 * Options of one `ask` call.
 *
 * @public
 *
 * @experimental This interface is experimental and may be changed or removed in future releases.
 */
export interface LlmCallOptions extends AiCallOptions {
  /** The reply limit in tokens for this call. The default is `maxTokens` of the `llm()` config. */
  maxTokens?: number;
}

/**
 * The operation that {@link llm} returns.
 *
 * @public
 *
 * @experimental This interface is experimental and may be changed or removed in future releases.
 */
export interface Llm {
  /**
   * Returns the model's reply as text, in one durable step.
   *
   * @remarks
   * Limits:
   *
   * - `input` is optional. It is a string or a value that `JSON.stringify`
   *   can encode.
   * - The function's role needs what the transport calls. With the default
   *   `bedrockTransport()`, that is `bedrock:InvokeModel` on the model, and
   *   on the inference profile when the model ID names one.
   * - The reply is at most `maxTokens` tokens, 1024 by default. A reply that
   *   reaches the limit fails the attempt with `LlmMaxTokensError`. Raise
   *   `maxTokens`, because a retry with the same limit stops at the same
   *   place.
   * - A reply that stops for another reason, such as a guardrail that
   *   intervened, fails the attempt with `LlmStoppedError`.
   * - A failed call rejects with the error of the step's last attempt. The
   *   step retries with the core SDK's default strategy, or with
   *   `retryStrategy` when it is set.
   * - The reply is checkpointed, so it must fit the 256 KB checkpoint limit.
   *
   * @param context - The context to create the step in.
   * @param question - The instruction to the model.
   * @param input - The text or data that the question is about.
   * @param options - The step name and the reply limit for this call.
   */
  ask(
    context: DurableContext,
    question: string,
    input?: AiInput,
    options?: LlmCallOptions,
  ): DurablePromise<string>;
}
