import { DurableOperationError } from "@aws/durable-execution-sdk-js";

/** The options of an AI error. `errorData` is set when the SDK rebuilds it. */
interface AiErrorOptions {
  cause?: unknown;
  errorData?: string | undefined;
}

function asError(cause: unknown): Error | undefined {
  return cause instanceof Error ? cause : undefined;
}

/** Reads one field of the JSON in `errorData`. */
function dataField(errorData: string | undefined, key: string): unknown {
  if (errorData === undefined) {
    return undefined;
  }
  try {
    const data: unknown = JSON.parse(errorData);
    return typeof data === "object" && data !== null
      ? (data as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The base class of the errors that the `decider` and `llm` operations throw.
 *
 * @remarks
 * An operation call rejects with the class that the step's last attempt
 * threw, on the first run and on replay. The SDK checkpoints the error type,
 * the message, and `errorData`. So a field such as {@link DeciderError.status}
 * is stored in `errorData` as JSON, and it is the same on replay.
 *
 * The class is restored at the operation's own boundary. A caller's own
 * `runInChildContext` wraps the failure in `ChildContextError`. The inner
 * error is then a `StepError` whose `cause.name` is the AI error type.
 *
 * Any other failure of the step, such as an AWS access-denied error, rejects
 * with the SDK's `StepError`.
 *
 * @public
 *
 * @experimental This class is experimental and may be changed or removed in future releases.
 */
export class AiError extends DurableOperationError {
  readonly errorType: string = "AiError";

  constructor(message: string, options?: AiErrorOptions) {
    super(message, asError(options?.cause), options?.errorData);
  }
}

/**
 * The decision model could not be reached, or answered with an HTTP error.
 *
 * @public
 *
 * @experimental This class is experimental and may be changed or removed in future releases.
 */
export class DeciderError extends AiError {
  override readonly errorType: string = "DeciderError";

  constructor(message: string, options?: AiErrorOptions & { status?: number }) {
    super(message, {
      cause: options?.cause,
      errorData:
        options?.status === undefined
          ? options?.errorData
          : JSON.stringify({ status: options.status }),
    });
  }

  /** The HTTP status, when the decision model answered. */
  get status(): number | undefined {
    const status = dataField(this.errorData, "status");
    return typeof status === "number" ? status : undefined;
  }
}

/**
 * The decision model answered, but the answer is not usable: it has the wrong
 * shape, or it names an option that the caller did not offer. This usually
 * means that the server speaks another version of the `/v1/systemone` API.
 *
 * @public
 *
 * @experimental This class is experimental and may be changed or removed in future releases.
 */
export class DeciderInvalidResponseError extends AiError {
  override readonly errorType: string = "DeciderInvalidResponseError";
}

/**
 * The text model stopped for a reason other than the end of its reply, such
 * as a guardrail that intervened or a filtered reply. The reply is not
 * returned. Its `stopReason` says why.
 *
 * @public
 *
 * @experimental This class is experimental and may be changed or removed in future releases.
 */
export class LlmStoppedError extends AiError {
  override readonly errorType: string = "LlmStoppedError";

  constructor(stopReason: string, options?: AiErrorOptions) {
    super(
      `The model stopped with the reason "${stopReason}". The reply is not returned.`,
      {
        cause: options?.cause,
        errorData: options?.errorData ?? JSON.stringify({ stopReason }),
      },
    );
  }

  /**
   * Why the model stopped: the Converse `stopReason` on Bedrock, such as
   * `guardrail_intervened`, or the transport's `stopReason`.
   */
  get stopReason(): string {
    const reason = dataField(this.errorData, "stopReason");
    return typeof reason === "string" ? reason : "";
  }
}

/**
 * The text model's reply stopped at the `maxTokens` limit. A retry with the
 * same limit stops at the same place, so raise `maxTokens`.
 *
 * @public
 *
 * @experimental This class is experimental and may be changed or removed in future releases.
 */
export class LlmMaxTokensError extends AiError {
  override readonly errorType: string = "LlmMaxTokensError";
}

/**
 * The gateway could not be reached, or answered with an HTTP error. The
 * gateway is Amazon Bedrock Gateway, and the request used the Anthropic
 * Messages API.
 *
 * @public
 *
 * @experimental This class is experimental and may be changed or removed in future releases.
 */
export class LlmGatewayError extends AiError {
  override readonly errorType: string = "LlmGatewayError";

  constructor(
    message: string,
    options?: AiErrorOptions & {
      /** The HTTP status, when the gateway answered. */
      status?: number;
      /** The `x-amzn-gateway-refusal` code, when the gateway sent one. */
      refusal?: string;
      /** The `retry-after` value in seconds, when the gateway sent one. */
      retryAfter?: number;
    },
  ) {
    const data: Record<string, unknown> = {};
    if (options?.status !== undefined) data.status = options.status;
    if (options?.refusal !== undefined) data.refusal = options.refusal;
    if (options?.retryAfter !== undefined) {
      data.retryAfter = options.retryAfter;
    }
    super(message, {
      cause: options?.cause,
      errorData:
        options?.errorData ??
        (Object.keys(data).length > 0 ? JSON.stringify(data) : undefined),
    });
  }

  /** The HTTP status, when the gateway answered. */
  get status(): number | undefined {
    const status = dataField(this.errorData, "status");
    return typeof status === "number" ? status : undefined;
  }

  /** The gateway's refusal code, such as `gateway_spending_limit_exceeded`. */
  get refusal(): string | undefined {
    const refusal = dataField(this.errorData, "refusal");
    return typeof refusal === "string" ? refusal : undefined;
  }

  /** The `retry-after` value in seconds, when the gateway sent one. */
  get retryAfter(): number | undefined {
    const retryAfter = dataField(this.errorData, "retryAfter");
    return typeof retryAfter === "number" ? retryAfter : undefined;
  }
}

/**
 * Amazon Bedrock Gateway refused the request because a spend or rate limit
 * is used up. The gateway answers HTTP 429 and sets
 * `x-amzn-gateway-refusal: gateway_spending_limit_exceeded`. The request
 * stays over the limit until the limit refills, so a retry fails. The default
 * retry strategy still retries it: set a `retryStrategy` on `llm()` that
 * stops on this error. `retryAfter` says when to try again.
 *
 * @public
 *
 * @experimental This class is experimental and may be changed or removed in future releases.
 */
export class LlmGatewayBudgetExceededError extends LlmGatewayError {
  override readonly errorType: string = "LlmGatewayBudgetExceededError";
}

/**
 * Restores an AI error from the error that the SDK rebuilt from a
 * checkpoint, or returns `undefined` for any other error.
 *
 * The SDK rebuilds an error type it does not know as a `StepError`, and it
 * sets `cause.name` to the checkpointed type. The message and `errorData` are
 * kept, so the AI error is rebuilt from them.
 */
export function rebuildAiError(error: unknown): AiError | undefined {
  if (error instanceof AiError) {
    return error;
  }
  if (!(error instanceof DurableOperationError)) {
    return undefined;
  }
  const type =
    error.errorType === "StepError" ? error.cause?.name : error.errorType;
  const options = { cause: error.cause, errorData: error.errorData };
  switch (type) {
    case "AiError":
      return new AiError(error.message, options);
    case "DeciderError":
      return new DeciderError(error.message, options);
    case "DeciderInvalidResponseError":
      return new DeciderInvalidResponseError(error.message, options);
    case "LlmMaxTokensError":
      return new LlmMaxTokensError(error.message, options);
    case "LlmGatewayError":
      return new LlmGatewayError(error.message, options);
    case "LlmGatewayBudgetExceededError":
      return new LlmGatewayBudgetExceededError(error.message, options);
    case "LlmStoppedError": {
      const reason = dataField(error.errorData, "stopReason");
      return new LlmStoppedError(
        typeof reason === "string" ? reason : "unknown",
        options,
      );
    }
    default:
      return undefined;
  }
}
