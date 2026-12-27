import type { ErrorObject } from "../../types/wire";
import { STORE_STACK_TRACES } from "../../utils/constants/constants";
// Type-only import to avoid a runtime circular dependency with types/batch.
import type { CompletionReason } from "../../types/batch";

/**
 * Valid {@link CompletionReason} values, used to validate a reason read back
 * from a checkpoint. Typed as `Record<CompletionReason, true>` so it is
 * exhaustive by construction: a new value in the {@link CompletionReason}
 * union is a compile error until it is listed here.
 *
 * @internal
 */
export const VALID_COMPLETION_REASONS: Record<CompletionReason, true> = {
  ALL_COMPLETED: true,
  MIN_SUCCESSFUL_REACHED: true,
  FAILURE_TOLERANCE_EXCEEDED: true,
  CUSTOM_COMPLETION_SUCCEEDED: true,
  CUSTOM_COMPLETION_FAILED: true,
};

/**
 * Reads the completion reason of a checkpointed BatchCompletionError from its
 * message. The wire error object has no field of its own for it, and
 * `errorData` belongs to the caller. The default message ends with
 * `(<reason>)`. A custom message carries no reason, so the result falls back
 * to `CUSTOM_COMPLETION_FAILED`, the only reason `throwIfError` throws for.
 */
function completionReasonFromMessage(
  message: string | undefined,
): CompletionReason {
  const reason = message?.match(/\(([A-Z_]+)\)$/)?.[1];
  return reason !== undefined && Object.hasOwn(VALID_COMPLETION_REASONS, reason)
    ? (reason as CompletionReason)
    : "CUSTOM_COMPLETION_FAILED";
}

/**
 * Base class for all durable operation errors
 *
 * @remarks
 * A checkpointed error is rebuilt from its saved name. Do not give an
 * application error the name of an SDK error class (for example
 * `CallbackError` or `StepError`): after a checkpoint it is rebuilt as that
 * SDK class.
 *
 * @public
 */
export abstract class DurableOperationError extends Error {
  abstract readonly errorType: string;
  // `declare` adds only the type. A plain field would run after super()
  // and reset the native cause to undefined.
  declare cause?: Error;
  public errorData?: string | undefined;
  public stackTrace?: string[];

  constructor(message: string, cause?: Error, errorData?: string) {
    super(message, { cause });
    this.name = this.constructor.name;
    this.errorData = errorData;

    // Preserve original stack trace if cause exists and stack traces are enabled
    if (STORE_STACK_TRACES && cause?.stack) {
      this.stackTrace = cause.stack.split(/\r?\n/);
    }
  }

  /**
   * Create DurableOperationError from ErrorObject (for reconstruction during replay)
   *
   * `preserveBatchCompletionError` is for the child-context and batch-result
   * paths, where a BatchCompletionError must keep its class. Other operation
   * paths keep the older behavior: an error an application threw from a step,
   * callback submitter, or condition check is rebuilt as StepError.
   */
  static fromErrorObject(
    errorObject: ErrorObject,
    options?: { preserveBatchCompletionError?: boolean },
  ): DurableOperationError {
    const cause = new Error(errorObject.ErrorMessage);
    cause.name = errorObject.ErrorType || "Error";
    // Error.stack is typed without undefined. A missing trace clears the stack.
    Object.assign(cause, { stack: errorObject.StackTrace?.join("\n") });

    // Determine error type and create appropriate instance
    switch (errorObject.ErrorType) {
      case "StepError":
        return new StepError(
          errorObject.ErrorMessage || "Step failed",
          cause,
          errorObject.ErrorData,
        );
      case "CallbackError":
        return new CallbackError(
          errorObject.ErrorMessage || "Callback failed",
          cause,
          errorObject.ErrorData,
        );
      case "CallbackExternalError":
        return new CallbackExternalError(
          errorObject.ErrorMessage || "Callback failed",
          cause,
          errorObject.ErrorData,
        );
      case "CallbackTimeoutError":
        return new CallbackTimeoutError(
          errorObject.ErrorMessage || "Callback timed out",
          cause,
          errorObject.ErrorData,
        );
      case "CallbackSubmitterError":
        return new CallbackSubmitterError(
          errorObject.ErrorMessage || "Callback submitter failed",
          cause,
          errorObject.ErrorData,
        );
      case "InvokeError":
        return new InvokeError(
          errorObject.ErrorMessage || "Invoke failed",
          cause,
          errorObject.ErrorData,
        );
      case "ChildContextError":
        return new ChildContextError(
          errorObject.ErrorMessage || "Child context failed",
          cause,
          errorObject.ErrorData,
        );
      case "WaitForConditionError":
        return new WaitForConditionError(
          errorObject.ErrorMessage || "Wait for condition failed",
          cause,
          errorObject.ErrorData,
        );
      case "PromiseCombinatorError":
        return new PromiseCombinatorError(
          errorObject.ErrorMessage || "Promise combinator failed",
          cause,
          errorObject.ErrorData,
        );
      case "BatchCompletionError":
        if (options?.preserveBatchCompletionError) {
          return new BatchCompletionError(
            completionReasonFromMessage(errorObject.ErrorMessage),
            errorObject.ErrorMessage,
            cause,
            errorObject.ErrorData,
          );
        }
        return new StepError(
          errorObject.ErrorMessage || "Unknown error",
          cause,
          errorObject.ErrorData,
        );
      default:
        return new StepError(
          errorObject.ErrorMessage || "Unknown error",
          cause,
          errorObject.ErrorData,
        );
    }
  }

  /**
   * Convert to ErrorObject for serialization.
   * When errorData is undefined, walks the cause chain to surface the first
   * errorData found — prevents loss across runInChildContext boundaries.
   */
  toErrorObject(): ErrorObject {
    let errorData = this.errorData;
    if (errorData === undefined) {
      let node: unknown = this.cause;
      for (let i = 0; i < 10 && node; i++) {
        if (
          node instanceof DurableOperationError &&
          typeof node.errorData === "string"
        ) {
          errorData = node.errorData;
          break;
        }
        node = node instanceof Error ? node.cause : undefined;
      }
    }
    return {
      ErrorType: this.errorType,
      ErrorMessage: this.message,
      ErrorData: errorData,
      StackTrace: STORE_STACK_TRACES
        ? this.cause?.stack?.split(/\r?\n/) || this.stack?.split(/\r?\n/)
        : undefined,
    };
  }
}

/**
 * Error thrown when a step operation fails
 * @public
 */
export class StepError extends DurableOperationError {
  readonly errorType = "StepError";

  constructor(message?: string, cause?: Error, errorData?: string) {
    super(message || "Step failed", cause, errorData);
  }
}

/**
 * Base error for all callback operation failures.
 *
 * Acts as the parent class for the more specific callback errors, so callers
 * can catch every callback-related failure with a single
 * `instanceof CallbackError` check:
 *
 * ```
 * CallbackError
 *   +- CallbackExternalError   // external entity reported failure
 *   +- CallbackTimeoutError    // callback timed out
 *   +- CallbackSubmitterError  // submitter function failed
 * ```
 *
 * It is also thrown directly for internal callback failures that do not fall
 * into one of the more specific categories (e.g. a missing callback ID).
 *
 * @public
 */
export class CallbackError extends DurableOperationError {
  readonly errorType: string = "CallbackError";

  constructor(message?: string, cause?: Error, errorData?: string) {
    super(message || "Callback failed", cause, errorData);
  }
}

/**
 * Error thrown when the external entity completes a callback with a failure
 * (e.g. via SendDurableExecutionCallbackFailure) instead of a success.
 * @public
 */
export class CallbackExternalError extends CallbackError {
  readonly errorType = "CallbackExternalError";

  constructor(message?: string, cause?: Error, errorData?: string) {
    super(message || "Callback failed", cause, errorData);
  }
}

/**
 * Error thrown when a callback operation times out
 * @public
 */
export class CallbackTimeoutError extends CallbackError {
  readonly errorType = "CallbackTimeoutError";

  constructor(message?: string, cause?: Error, errorData?: string) {
    super(message || "Callback timed out", cause, errorData);
  }
}

/**
 * Error thrown when a callback submitter fails
 * @public
 */
export class CallbackSubmitterError extends CallbackError {
  readonly errorType = "CallbackSubmitterError";

  constructor(message?: string, cause?: Error, errorData?: string) {
    super(message || "Callback submitter failed", cause, errorData);
  }
}

/**
 * Error thrown when an invoke operation fails
 * @public
 */
export class InvokeError extends DurableOperationError {
  readonly errorType = "InvokeError";

  constructor(message?: string, cause?: Error, errorData?: string) {
    super(message || "Invoke failed", cause, errorData);
  }
}

/**
 * Error thrown when a child context operation fails
 * @public
 */
export class ChildContextError extends DurableOperationError {
  readonly errorType = "ChildContextError";

  constructor(message?: string, cause?: Error, errorData?: string) {
    super(message || "Child context failed", cause, errorData);
  }
}

/**
 * Error thrown when a promise combinator operation fails
 * @public
 */
export class PromiseCombinatorError extends DurableOperationError {
  readonly errorType = "PromiseCombinatorError";

  constructor(message?: string, cause?: Error, errorData?: string) {
    super(message || "Promise combinator failed", cause, errorData);
  }
}

/**
 * Error thrown when a wait for condition operation fails
 * @public
 */
export class WaitForConditionError extends DurableOperationError {
  readonly errorType = "WaitForConditionError";

  constructor(message?: string, cause?: Error, errorData?: string) {
    super(message || "Wait for condition failed", cause, errorData);
  }
}

/**
 * Error thrown by {@link BatchResult.throwIfError} when a map/parallel batch
 * completed as failed because a custom `shouldComplete` decision returned a
 * `FAILED` outcome (`CUSTOM_COMPLETION_FAILED`) — even when no individual item
 * failed (e.g. a required quorum could not be met).
 *
 * When this error is checkpointed (for example when it leaves a
 * `runInChildContext`), `completionReason` is rebuilt from the default
 * message, which ends with `(<reason>)`. With a custom message, the rebuilt
 * error reads the reason at the end of that message, or
 * `CUSTOM_COMPLETION_FAILED` when there is none.
 * @public
 */
export class BatchCompletionError extends DurableOperationError {
  readonly errorType = "BatchCompletionError";

  constructor(
    /** The completion reason that caused the batch to be treated as failed. */
    public readonly completionReason: CompletionReason,
    message?: string,
    cause?: Error,
    errorData?: string,
  ) {
    super(
      message ||
        `Batch completed as failed by shouldComplete (${completionReason})`,
      cause,
      errorData,
    );
  }
}

/**
 * A DAG task name is invalid.
 *
 * @experimental
 */
export class DagInvalidTaskNameError extends DurableOperationError {
  readonly errorType = "DagInvalidTaskNameError";

  constructor(message?: string, cause?: Error, errorData?: string) {
    super(message || "Invalid DAG task name", cause, errorData);
    this.name = "DagInvalidTaskNameError";
  }
}

/**
 * Two tasks in one DAG use the same name.
 *
 * @experimental
 */
export class DagDuplicateTaskError extends DurableOperationError {
  readonly errorType = "DagDuplicateTaskError";

  constructor(message?: string, cause?: Error, errorData?: string) {
    super(message || "Duplicate DAG task name", cause, errorData);
    this.name = "DagDuplicateTaskError";
  }
}

/**
 * A dependency handle does not belong to this DAG's registration.
 *
 * @experimental
 */
export class DagForeignDependencyError extends DurableOperationError {
  readonly errorType = "DagForeignDependencyError";

  constructor(message?: string, cause?: Error, errorData?: string) {
    super(message || "Foreign DAG dependency", cause, errorData);
    this.name = "DagForeignDependencyError";
  }
}

/**
 * The task dependencies contain a cycle.
 *
 * @experimental
 */
export class DagCycleError extends DurableOperationError {
  readonly errorType = "DagCycleError";

  constructor(message?: string, cause?: Error, errorData?: string) {
    super(message || "DAG dependency cycle", cause, errorData);
    this.name = "DagCycleError";
  }
}

/**
 * A task method was called after the DAG registration closed.
 *
 * @experimental
 */
export class DagRegistrationClosedError extends DurableOperationError {
  readonly errorType = "DagRegistrationClosedError";

  constructor(message?: string, cause?: Error, errorData?: string) {
    super(message || "DAG registration is closed", cause, errorData);
    this.name = "DagRegistrationClosedError";
  }
}

/**
 * The DAG registration passed validation, but execution is not implemented yet.
 *
 * @internal
 */
export class DagNotImplementedError extends DurableOperationError {
  readonly errorType = "DagNotImplementedError";

  constructor(message?: string, cause?: Error, errorData?: string) {
    super(message || "DAG execution is not implemented", cause, errorData);
    this.name = "DagNotImplementedError";
  }
}
