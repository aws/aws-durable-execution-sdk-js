import type { Serdes } from "../utils/serdes/serdes";
import type { StepContext } from "./logger";
import type { DurableLogger, Duration } from "../types";

/**
 * Decision returned by a retry strategy function
 *
 * @remarks
 * Returned by retry strategy functions to indicate whether an operation should be retried
 * and how long to wait before the next attempt.
 *
 * @example
 * ```typescript
 * // Don't retry
 * { shouldRetry: false }
 *
 * // Retry after 5 seconds
 * { shouldRetry: true, delay: { seconds: 5 } }
 *
 * // Retry after 2 minutes
 * { shouldRetry: true, delay: { minutes: 2 } }
 * ```
 *
 * @see {@link createRetryStrategy} for creating retry strategies
 *
 * @public
 */
export interface RetryDecision {
  /** Whether the operation should be retried */
  shouldRetry: boolean;
  /**
   * Delay before the next retry attempt
   * @remarks Only used when `shouldRetry` is true. If not specified, defaults to 1 second.
   */
  delay?: Duration;
  /**
   * Pauses the durable execution after this failed attempt.
   *
   * @remarks
   * When `pause` is true and `shouldRetry` is true, the SDK saves the retry as usual, calls
   * the Lambda `PauseDurableExecution` API and ends the invocation. An operator resumes the
   * execution with the Lambda `ResumeDurableExecution` API. After the resume, the next attempt
   * runs. When `shouldRetry` is false, the SDK ignores `pause` and the step fails as usual. So
   * `pause` never changes how many attempts run.
   *
   * A pause happens only when the step function threw in this invocation. A step that was
   * interrupted in an earlier invocation does not pause. Steps and the submitter step of
   * `waitForCallback` use `pause`. {@link withRetry} ignores it.
   *
   * The function's execution role needs `lambda:PauseDurableExecution` on the function's own
   * durable execution ARNs. You give it that permission. If the function uses a customer
   * managed AWS KMS key, the role also needs `kms:Decrypt` on that key. Without these
   * permissions, the pause call fails, the SDK logs a warning and the step retries as usual.
   * The step also retries as usual when the `DurableExecutionClient` has no `pauseExecution`
   * method, for example a custom transport.
   *
   * The pause ends the invocation at once. With a {@link StepConfig.onPause} hook, it ends when
   * the hook returns or when another `parallel` or `map` branch next sends a checkpoint,
   * whichever comes first. A step that is still running in another branch is then stopped.
   * After the resume, an at-least-once step runs again, and an `AtMostOnce` step
   * counts it as an interrupted attempt.
   *
   * To run code after the pause, for example to send the execution ARN to a queue, use
   * {@link StepConfig.onPause}.
   *
   * @defaultValue false
   * @experimental This option is experimental and may be changed or removed in future releases.
   */
  pause?: boolean;
}

/**
 * Information about a pause, passed to {@link StepConfig.onPause}.
 *
 * @experimental This type is experimental and may be changed or removed in future releases.
 * @public
 */
export interface StepPauseInfo {
  /** ARN of the paused durable execution. Pass it to the Lambda `ResumeDurableExecution` API. */
  durableExecutionArn: string;
  /** Name of the step. Undefined for a step without a name. */
  stepName?: string | undefined;
  /** Id of the step, as it appears in the execution history. */
  stepId: string;
  /** Number of the failed attempt that paused the execution. The first attempt is 1. */
  attempt: number;
  /** Error that failed the attempt. */
  error: Error;
}

/**
 * Execution semantics for step operations.
 *
 * @remarks
 * These semantics control how step execution is checkpointed and replayed. **Important**: The guarantees apply *per
 * retry attempt*, not per overall workflow execution.
 *
 * With retries enabled (the default), a step could execute multiple times across different retry attempts even when
 * using `AtMostOnce`. To achieve step-level at-most-once execution, combine `AtMostOnce` with a retry
 * strategy that disables retries (`shouldRetry: false`).
 *
 * @example
 * ```typescript
 * // At-least-once per retry (default) - safe for idempotent operations
 * await context.step("send-notification", async () => sendEmail(), {
 *   semantics: StepSemantics.AtLeastOnce,
 * });
 *
 * // At-most-once per retry - for non-idempotent operations
 * await context.step("charge-payment", async () => processPayment(), {
 *   semantics: StepSemantics.AtMostOnce,
 *   retryStrategy: () => ({ shouldRetry: false }),
 * });
 * ```
 *
 * @public
 */
export enum StepSemantics {
  /**
   * At-most-once execution per retry attempt.
   *
   * @remarks
   * A checkpoint is created before step execution. If a failure occurs after the checkpoint
   * but before step completion, the previous step retry attempt is skipped on replay.
   *
   * **Note**: This is "at-most-once *per retry*". With multiple retry attempts, the step
   * could still execute multiple times across different retries. To guarantee the step
   * executes at most once, disable retries by returning
   * `{ shouldRetry: false }` from your retry strategy.
   */
  AtMostOnce = "AT_MOST_ONCE_PER_RETRY",

  /**
   * At-least-once execution per retry attempt (default).
   *
   * @remarks
   * The step will execute at least once on each retry attempt. If the step succeeds
   * but the checkpoint fails (e.g., due to a sandbox crash), the step will re-execute
   * on replay. This is the safer default for operations that are idempotent or can
   * tolerate duplicate execution.
   */
  AtLeastOnce = "AT_LEAST_ONCE_PER_RETRY",

  /**
   * At-least-once execution per retry attempt, without waiting for the result checkpoint.
   *
   * @remarks
   * Works like `AtLeastOnce`, with one change. The step returns its result as soon as
   * the result is queued for checkpointing. It does not wait for the service to save it. So the
   * step has lower latency.
   *
   * The handler code after the step can run before the result is saved. If the invocation ends
   * before the save, the step runs again on replay, like `AtLeastOnce`. Checkpoints are
   * sent in order. So any later checkpoint that the service accepts also saves this result.
   *
   * On that replay the step can return a different value. Later steps then run again with the
   * new value, and their earlier side effects used the old one. So do not use this mode for a
   * step whose result becomes an idempotency key or a client token for a later step.
   *
   * In a `map` or `parallel` item that keeps running after the batch completes, a step in this
   * mode does not stop the item. The item keeps running new steps, with no record in the
   * history, until it reaches an operation that waits for a checkpoint.
   *
   * Only the success checkpoint is not awaited. A failed attempt waits for its `RETRY` or
   * `FAIL` checkpoint, like `AtLeastOnce`.
   *
   * @experimental This value is experimental and may be changed or removed in future releases.
   */
  AtLeastOnceAsync = "AT_LEAST_ONCE_ASYNC",

  /**
   * @deprecated Use `StepSemantics.AtMostOnce` instead. It has the same value and behavior.
   */
  AtMostOncePerRetry = AtMostOnce,

  /**
   * @deprecated Use `StepSemantics.AtLeastOnce` instead. It has the same value and behavior.
   */
  AtLeastOncePerRetry = AtLeastOnce,
}

/**
 * Jitter strategy for retry delays to prevent thundering herd. Jitter reduces simultaneous retry attempts
 * by spreading retries out over a randomized delay interval.
 *
 * @public
 */
export enum JitterStrategy {
  /** No jitter - use exact calculated delay */
  NONE = "NONE",
  /** Full jitter - random delay between 0 and calculated delay */
  FULL = "FULL",
  /** Half jitter - random delay between 50% and 100% of calculated delay */
  HALF = "HALF",
}

/**
 * Configuration options for step operations
 * @public
 */
export interface StepConfig<T> {
  /**
   * Strategy for retrying failed step executions.
   *
   * @defaultValue `DurableExecutionConfig.defaultRetryStrategy`, or `retryPresets.default`
   * when that is not set.
   */
  retryStrategy?: (error: Error, attemptCount: number) => RetryDecision;
  /**
   * Execution semantics for the step (at-most-once or at-least-once per retry).
   *
   * @defaultValue `DurableExecutionConfig.defaultStepSemantics`, or `StepSemantics.AtLeastOnce`
   * when that is not set.
   */
  semantics?: StepSemantics;
  /** Serialization/deserialization configuration for step data */
  serdes?: Serdes<T>;
  /**
   * Subtype recorded in the checkpoint, in replay validation, and in plugin
   * events. The default is `"Step"`.
   *
   * A custom operation built from steps uses this to label its steps, so
   * history and plugins can filter them without parsing names. The service
   * accepts 1 to 32 characters from `[a-zA-Z0-9-_]`. An empty string selects
   * the default.
   *
   * Replay compares the subtype with the checkpoint. So changing the subtype
   * of an existing step is a breaking change for executions in flight.
   */
  subType?: string;
  /**
   * Runs after the step paused the execution, before the SDK ends the invocation.
   *
   * @remarks
   * The SDK calls the hook only when a retry decision with `pause: true` paused the
   * execution (see {@link RetryDecision.pause}) and awaits it. The hook does not run when the
   * pause call fails, when the `DurableExecutionClient` has no `pauseExecution` method, or
   * when `shouldRetry` is false. Use it to act on the pause from code, for example to send
   * the execution ARN to an Amazon SQS queue. A consumer of the queue later calls the Lambda
   * `ResumeDurableExecution` API.
   *
   * If the hook throws, the SDK logs a warning through the logger and the execution stays
   * paused. The error does not fail the step or the execution.
   *
   * The SDK ends the invocation after the hook returns. In a `parallel` or `map`, other
   * branches keep running while the hook runs. Once the pause takes effect, the service answers
   * checkpoints without a token. So the next checkpoint from another branch can end the
   * invocation before the hook returns, and the hook's work can be lost. For the same reason, do
   * not call `DurableContext` operations in the hook.
   *
   * The hook is not checkpointed and does not run on replay. So it runs at most once per
   * pause. If the invocation times out or crashes while the hook runs, the hook's work can be
   * lost. The time the hook takes counts toward the function timeout. As a backup signal, use
   * the Amazon EventBridge `Durable Execution Status Change` event with the status `PAUSED`.
   *
   * The function's execution role needs permission for what the hook calls, for example
   * `sqs:SendMessage` on the queue.
   *
   * @example
   * ```typescript
   * const sqs = new SQSClient({});
   *
   * await context.step("charge-card", chargeCard, {
   *   retryStrategy: createRetryStrategy({ maxAttempts: 10, pauseEvery: 3 }),
   *   onPause: async ({ durableExecutionArn }) => {
   *     await sqs.send(
   *       new SendMessageCommand({
   *         QueueUrl: pausedQueueUrl,
   *         MessageBody: JSON.stringify({ durableExecutionArn }),
   *       }),
   *     );
   *   },
   * });
   * ```
   *
   * @experimental This option is experimental and may be changed or removed in future releases.
   */
  onPause?: ((info: StepPauseInfo) => Promise<void> | void) | undefined;
}

/**
 * Function to be executed as a durable step
 * @param context - Context for logging and other operations during step execution
 * @returns Promise resolving to the step result
 * @public
 */
export type StepFunc<T, Logger extends DurableLogger = DurableLogger> = (
  context: StepContext<Logger>,
) => Promise<T>;
