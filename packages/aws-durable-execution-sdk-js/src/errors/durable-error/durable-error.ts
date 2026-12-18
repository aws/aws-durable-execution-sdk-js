import type { ErrorObject } from "../../types/wire";
import { STORE_STACK_TRACES } from "../../utils/constants/constants";
// Type-only import to avoid a runtime circular dependency with types/batch.
import type { CompletionReason } from "../../types/batch";

/**
 * Base class for all durable operation errors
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
   */
  static fromErrorObject(errorObject: ErrorObject): DurableOperationError {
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
      case "DagInvalidTaskNameError":
        return new DagInvalidTaskNameError(
          errorObject.ErrorMessage || "Invalid DAG task name",
          cause,
          errorObject.ErrorData,
        );
      case "DagDuplicateTaskError":
        return new DagDuplicateTaskError(
          errorObject.ErrorMessage || "Duplicate DAG task name",
          cause,
          errorObject.ErrorData,
        );
      case "DagForeignDependencyError":
        return new DagForeignDependencyError(
          errorObject.ErrorMessage || "Foreign DAG dependency",
          cause,
          errorObject.ErrorData,
        );
      case "DagCycleError":
        return new DagCycleError(
          errorObject.ErrorMessage || "DAG dependency cycle",
          cause,
          errorObject.ErrorData,
        );
      case "DagInvalidTriggerRuleError":
        return new DagInvalidTriggerRuleError(
          errorObject.ErrorMessage || "Invalid DAG trigger rule",
          cause,
          errorObject.ErrorData,
        );
      case "DagRegistrationClosedError":
        return new DagRegistrationClosedError(
          errorObject.ErrorMessage || "DAG registration is closed",
          cause,
          errorObject.ErrorData,
        );
      case "DagNotImplementedError":
        return new DagNotImplementedError(
          errorObject.ErrorMessage || "DAG execution is not implemented",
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
 * A task uses a trigger rule that this release does not support.
 *
 * @experimental
 */
export class DagInvalidTriggerRuleError extends DurableOperationError {
  readonly errorType = "DagInvalidTriggerRuleError";

  constructor(message?: string, cause?: Error, errorData?: string) {
    super(message || "Invalid DAG trigger rule", cause, errorData);
    this.name = "DagInvalidTriggerRuleError";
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
