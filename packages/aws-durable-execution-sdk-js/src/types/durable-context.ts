import type { Context } from "aws-lambda";
import type { LoggerConfig } from "./logger";
import type { SerdesConfig } from "../utils/serdes/serdes";
import type { StepFunc, StepConfig } from "./step";
import type { ChildFunc, ChildConfig } from "./child-context";
import type { InvokeConfig } from "./invoke";
import type { Duration } from "./core";
import type {
  CreateCallbackConfig,
  CreateCallbackResult,
  WaitForCallbackSubmitterFunc,
  WaitForCallbackConfig,
} from "./callback";
import type {
  WaitForConditionCheckFunc,
  WaitForConditionConfig,
} from "./wait-condition";
import type {
  MapFunc,
  MapConfig,
  ParallelFunc,
  ParallelConfig,
  NamedParallelBranch,
  BatchResult,
} from "./batch";
import { DurablePromise } from "./durable-promise";
import type { DurableContextLogger, DurableLogger } from "./durable-logger";

/**
 * The context that a durable handler receives. Its methods run durable
 * operations: `step`, `wait`, `invoke`, `runInChildContext`, `map`,
 * `parallel`, `waitForCallback`, `createCallback` and `waitForCondition`.
 *
 * @remarks
 * The SDK checkpoints the result of each operation. On replay, a step that
 * already finished returns its checkpointed result and does not run again. A
 * child context can run its function again on replay. So call the operations
 * in the same order on every replay. Put side effects in steps, and keep all
 * other code deterministic, including code inside child contexts.
 *
 * @public
 */
export interface DurableContext<TLogger extends DurableLogger = DurableLogger> {
  /**
   * The underlying AWS Lambda context
   */
  lambdaContext: Context;

  /**
   * Logger instance for this context, optionally enriched with durable execution metadata
   * if the logger supports it. By default the default logger will emit logs following this
   * structure:
   * ```json
   * {
   *   "timestamp": "2025-11-21T18:39:24.743Z",
   *   "executionArn": "arn:aws:lambda:...",
   *   "level": "INFO",
   *   "operationId": "abc123",
   *   "message": { "userId": "123", "action": "login" }
   *   "requestId": "72171fff-70c9-4066-b819-11d3eb549de0",
   * }
   * ```
   
   * @example
   * ```typescript
   * // Basic usage
   * context.logger.info("User logged in", { userId: "123" });
   *
   * // Error logging
   * context.logger.error("Database connection failed", error, { retryCount: 3 });
   *
   * // With custom logger
   * import { Logger } from '@aws-lambda-powertools/logger';
   * const powertoolsLogger = new Logger();
   * context.configureLogger({ customLogger: powertoolsLogger });
   * ```
   */
  logger: DurableContextLogger<TLogger>;

  /**
   * Readonly metadata about the current execution context
   */
  executionContext: {
    /**
     * The ARN of the current durable execution
     */
    readonly durableExecutionArn: string;
  };

  /**
   * Executes a function as a durable step with automatic retry and state persistence
   *
   * @remarks
   * **IMPORTANT**: `step()` is designed for single atomic operations and cannot be used to group
   * multiple durable operations (like other steps, waits, or child contexts). The step function
   * receives a simple `StepContext` (providing a logger, the current retry `attempt` number and
   * an abort `signal`), not a full `DurableContext`.
   *
   * **To group multiple durable operations, use `runInChildContext()` instead:**
   * ```typescript
   * // ❌ WRONG: Cannot call durable operations inside step
   * await context.step("process-order", async (ctx) => {
   *   await context.wait({ seconds: 1 });    // ERROR: context not available
   *   await context.step(async () => ...);   // ERROR: context not available
   *   return result;
   * });
   *
   * // ✅ CORRECT: Use runInChildContext to group operations
   * await context.runInChildContext("process-order", async (childCtx) => {
   *   await childCtx.wait({ seconds: 1 });
   *   const step1 = await childCtx.step(async () => validateOrder(order));
   *   const step2 = await childCtx.step(async () => chargePayment(step1));
   *   return step2;
   * });
   * ```
   *
   * @param name - Step name for tracking and debugging
   * @param fn - Function to execute as a durable step
   * @param config - Optional configuration for retry strategy, semantics, and serialization
   * @throws \{StepError\} When the step function fails after all retry attempts are exhausted
   * @example
   * ```typescript
   * // ✅ Good: Single atomic operation
   * const result = await context.step(
   *   "fetch-user-data",
   *   async (ctx) => {
   *     return await fetchUserFromAPI(userId);
   *   },
   *   { retryStrategy: exponentialBackoff }
   * );
   * ```
   */
  step<TOutput>(
    name: string | undefined,
    fn: StepFunc<TOutput, TLogger>,
    config?: StepConfig<TOutput>,
  ): DurablePromise<TOutput>;

  /**
   * Executes a function as a durable step with automatic retry and state persistence
   *
   * @remarks
   * **IMPORTANT**: `step()` cannot group multiple durable operations. Use `runInChildContext()`
   * to group steps, waits, or other durable operations together. See the named overload for details.
   *
   * @param fn - Function to execute as a durable step
   * @param config - Optional configuration for retry strategy, semantics, and serialization
   * @throws \{StepError\} When the step function fails after all retry attempts are exhausted
   * @example
   * ```typescript
   * const result = await context.step(
   *   async (ctx) => {
   *     return await fetchUserFromAPI(userId);
   *   }
   * );
   * ```
   */
  step<TOutput>(
    fn: StepFunc<TOutput, TLogger>,
    config?: StepConfig<TOutput>,
  ): DurablePromise<TOutput>;

  /**
   * Invokes another durable or non-durable function with the specified input
   * @param name - Step name for tracking and debugging
   * @param funcId - Function ID or ARN. Alias/version qualifier required for durable functions only.
   * @param input - Input data to pass to the invoked function
   * @param config - Optional configuration for serialization
   * @throws \{InvokeError\} When the invoked function fails or times out
   * @example
   * ```typescript
   * // Invoking a durable function by arn using version qualifier
   * const result = await context.invoke(
   *   "process-payment",
   *   "arn:aws:lambda:us-east-1:123456789012:function:payment-processor:1",
   *   { amount: 100, currency: "USD" }
   * );
   * ```
   */
  invoke<TInput, TOutput>(
    name: string,
    funcId: string,
    input?: TInput,
    config?: InvokeConfig<TInput, TOutput>,
  ): DurablePromise<TOutput>;

  /**
   * Invokes another durable or non-durable function with the specified input
   * @param funcId - Function ID or ARN. Alias/version qualifier required for durable functions only.
   * @param input - Input data to pass to the invoked function
   * @param config - Optional configuration for serialization
   * @throws \{InvokeError\} When the invoked function fails or times out
   * @example
   * ```typescript
   * // Invoking a durable function by name using alias qualifier
   * const result = await context.invoke(
   *   "payment-processor-function:myalias",
   *   { amount: 100, currency: "USD" }
   * );
   * ```
   */
  invoke<TInput, TOutput>(
    funcId: string,
    input?: TInput,
    config?: InvokeConfig<TInput, TOutput>,
  ): DurablePromise<TOutput>;

  /**
   * Runs a function in a child context with isolated state and execution tracking
   * @param name - Step name for tracking and debugging
   * @param fn - Function to execute in the child context
   * @param config - Optional configuration for serialization and sub-typing
   * @throws \{ChildContextError\} When the child context function fails
   *
   * A child context groups durable operations, so its function should perform
   * at least one (`step`, `invoke`, `wait`, a nested context, ...). The child
   * context saves the function's result, so a replay returns it without
   * calling the function again. Two exceptions apply. A function that throws
   * is not retried, as a step is. A result larger than the checkpoint size
   * limit makes the function run again on every replay. So put plain
   * computation in a `step` instead.
   * @example
   * ```typescript
   * const result = await context.runInChildContext(
   *   "process-batch",
   *   async (childCtx) => {
   *     // Child context has its own step counter and state
   *     const step1 = await childCtx.step("validate", async () => validate(data));
   *     const step2 = await childCtx.step("transform", async () => transform(step1));
   *     return step2;
   *   },
   *   { subType: "batch-processor" }
   * );
   * ```
   */
  runInChildContext<TOutput>(
    name: string | undefined,
    fn: ChildFunc<TOutput, TLogger>,
    config?: ChildConfig<TOutput>,
  ): DurablePromise<TOutput>;

  /**
   * Runs a function in a child context with isolated state and execution tracking
   * @param fn - Function to execute in the child context
   * @param config - Optional configuration for serialization and sub-typing
   * @throws \{ChildContextError\} When the child context function fails
   *
   * A child context groups durable operations, so its function should perform
   * at least one (`step`, `invoke`, `wait`, a nested context, ...). The child
   * context saves the function's result, so a replay returns it without
   * calling the function again. Two exceptions apply. A function that throws
   * is not retried, as a step is. A result larger than the checkpoint size
   * limit makes the function run again on every replay. So put plain
   * computation in a `step` instead.
   * @example
   * ```typescript
   * const result = await context.runInChildContext(
   *   async (childCtx) => {
   *     return await childCtx.step(async () => processData(input));
   *   }
   * );
   * ```
   */
  runInChildContext<TOutput>(
    fn: ChildFunc<TOutput, TLogger>,
    config?: ChildConfig<TOutput>,
  ): DurablePromise<TOutput>;

  /**
   * Pauses execution for the specified duration
   * @param name - Step name for tracking and debugging
   * @param duration - Duration to wait
   * @example
   * ```typescript
   * // Wait 5 seconds before retrying
   * await context.wait("retry-delay", { seconds: 5 });
   *
   * // Wait for a longer duration
   * await context.wait("long-delay", { minutes: 5, seconds: 30 });
   * ```
   */
  wait(name: string, duration: Duration): DurablePromise<void>;

  /**
   * Pauses execution for the specified duration
   * @param duration - Duration to wait
   * @example
   * ```typescript
   * // Wait 30 seconds for rate limiting
   * await context.wait({ seconds: 30 });
   *
   * // Wait using multiple units
   * await context.wait({ hours: 1, minutes: 30 });
   * ```
   */
  wait(duration: Duration): DurablePromise<void>;

  /**
   * Waits for a condition to be met by periodically checking state
   * @param name - Step name for tracking and debugging
   * @param checkFunc - Function that checks the current state and returns updated state. The
   * second argument is a `WaitForConditionContext` (providing a logger and the current retry
   * `attempt` number, 1-based) that can be used for attempt-aware logic, e.g. escalating checks
   * or switching data sources on later attempts.
   * @param config - Configuration for initial state, wait strategy, and serialization
   * @example
   * ```typescript
   * const finalState = await context.waitForCondition(
   *   "wait-for-job-completion",
   *   async (currentState, ctx) => {
   *     const jobStatus = await checkJobStatus(currentState.jobId);
   *     return { ...currentState, status: jobStatus };
   *   },
   *   {
   *     initialState: { jobId: "job-123", status: "pending" },
   *     waitStrategy: (state, attempt) => {
   *       if (state.status === "completed") {
   *         return { shouldContinue: false };
   *       }
   *       return { shouldContinue: true, delay: { seconds: Math.min(attempt * 2, 60) } };
   *     }
   *   }
   * );
   * ```
   */
  waitForCondition<TOutput>(
    name: string | undefined,
    checkFunc: WaitForConditionCheckFunc<TOutput, TLogger>,
    config: WaitForConditionConfig<TOutput>,
  ): DurablePromise<TOutput>;

  /**
   * Waits for a condition to be met by periodically checking state
   * @param checkFunc - Function that checks the current state and returns updated state
   * @param config - Configuration for initial state, wait strategy, and serialization
   * @example
   * ```typescript
   * const result = await context.waitForCondition(
   *   async (state, ctx) => {
   *     const updated = await pollExternalAPI(state.requestId);
   *     return updated;
   *   },
   *   {
   *     initialState: { requestId: "req-456", ready: false },
   *     waitStrategy: (state, attempt) =>
   *       state.ready ? { shouldContinue: false } : { shouldContinue: true, delay: { seconds: 10 } }
   *   }
   * );
   * ```
   */
  waitForCondition<TOutput>(
    checkFunc: WaitForConditionCheckFunc<TOutput, TLogger>,
    config: WaitForConditionConfig<TOutput>,
  ): DurablePromise<TOutput>;

  /**
   * Creates a callback that external systems can complete
   * @param name - Step name for tracking and debugging
   * @param config - Optional configuration for timeout and serialization
   * @returns Tuple of [promise that resolves when callback is submitted, callback ID]
   * @throws \{CallbackError\} When callback fails, times out, or external system reports failure (thrown by the returned promise)
   * @example
   * ```typescript
   * const [callbackPromise, callbackId] = await context.createCallback(
   *   "external-approval",
   *   { timeout: { hours: 1 } } // 1 hour timeout
   * );
   *
   * // Send callback ID to external system
   * await sendApprovalRequest(callbackId, requestData);
   *
   * // Wait for external system to submit callback
   * const approvalResult = await callbackPromise;
   * ```
   */
  createCallback<TOutput = string>(
    name: string | undefined,
    config?: CreateCallbackConfig<TOutput>,
  ): DurablePromise<CreateCallbackResult<TOutput>>;

  /**
   * Creates a callback that external systems can complete
   * @param config - Optional configuration for timeout and serialization
   * @returns Tuple of [promise that resolves when callback is submitted, callback ID]
   * @throws \{CallbackError\} When callback fails, times out, or external system reports failure (thrown by the returned promise)
   * @example
   * ```typescript
   * const [promise, callbackId] = await context.createCallback({
   *   timeout: { minutes: 30 } // 30 minutes
   * });
   * await notifyExternalSystem(callbackId);
   * const result = await promise;
   * ```
   */
  createCallback<TOutput = string>(
    config?: CreateCallbackConfig<TOutput>,
  ): DurablePromise<CreateCallbackResult<TOutput>>;

  /**
   * Wait for an external system to complete a callback with the SendDurableExecutionCallbackSuccess or SendDurableExecutionCallbackFailure APIs.
   * @param name - Step name for tracking and debugging
   * @param submitter - Function that receives the callback ID and submits the callback
   * @param config - Optional configuration for timeout and retry behavior
   * @throws \{CallbackError\} When callback fails, times out, or external system reports failure
   * @example
   * ```typescript
   * const result = await context.waitForCallback(
   *   "wait-for-external-api",
   *   async (callbackId, ctx) => {
   *     // Submit callback ID to external system
   *     await submitToExternalAPI(callbackId);
   *   },
   *   { timeout: { minutes: 5 } }
   * );
   * ```
   */
  waitForCallback<TOutput = string>(
    name: string | undefined,
    submitter: WaitForCallbackSubmitterFunc<TLogger>,
    config?: WaitForCallbackConfig<TOutput>,
  ): DurablePromise<TOutput>;

  /**
   * Wait for an external system to complete a callback with the SendDurableExecutionCallbackSuccess or SendDurableExecutionCallbackFailure APIs.
   * @param submitter - Function that receives the callback ID and submits the callback
   * @param config - Optional configuration for timeout and retry behavior
   * @throws \{CallbackError\} When callback fails, times out, or external system reports failure
   * @example
   * ```typescript
   * const result = await context.waitForCallback(
   *   async (callbackId, ctx) => {
   *     await submitToExternalAPI(callbackId);
   *   }
   * );
   * ```
   */
  waitForCallback<TOutput = string>(
    submitter: WaitForCallbackSubmitterFunc<TLogger>,
    config?: WaitForCallbackConfig<TOutput>,
  ): DurablePromise<TOutput>;

  /**
   * Processes an array of items, applying durable operations to each with optional concurrency control
   * @param name - Step name for tracking and debugging
   * @param items - Array of items to process
   * @param mapFunc - Function to apply to each item (context, item, index, array) =\> Promise\<TOutput\>
   * @param config - Optional configuration for concurrency, completion behavior, and item naming
   * @example
   * ```typescript
   * const results = await context.map(
   *   "process-users",
   *   users,
   *   async (ctx, user, index) => processUser(user),
   *   {
   *     maxConcurrency: 2,
   *     itemNamer: (user, index) => `User-${user.id || index}`
   *   }
   * );
   * ```
   */
  map<TInput, TOutput>(
    name: string | undefined,
    items: TInput[],
    mapFunc: MapFunc<TInput, TOutput, TLogger>,
    config?: MapConfig<TInput, TOutput>,
  ): DurablePromise<BatchResult<TOutput>>;

  /**
   * Processes an array of items, applying durable operations to each with optional concurrency control
   * @param items - Array of items to process
   * @param mapFunc - Function to apply to each item (context, item, index, array) =\> Promise\<TOutput\>
   * @param config - Optional configuration for concurrency and completion behavior
   * @example
   * ```typescript
   * const results = await context.map(
   *   [1, 2, 3],
   *   async (ctx, item, index) => item * 2
   * );
   * ```
   */
  map<TInput, TOutput>(
    items: TInput[],
    mapFunc: MapFunc<TInput, TOutput, TLogger>,
    config?: MapConfig<TInput, TOutput>,
  ): DurablePromise<BatchResult<TOutput>>;

  /**
   * Executes multiple branches with durable operations in parallel with optional concurrency control
   * @param name - Step name for tracking and debugging
   * @param branches - Array of functions or named branches to execute in parallel (all must return same type)
   * @param config - Optional configuration for concurrency and completion behavior
   * @example
   * ```typescript
   * // Strict: all branches must return string
   * const results = await context.parallel<string>(
   *   "parallel-operations",
   *   [
   *     async (ctx) => ctx.step(async () => "result1"),
   *     async (ctx) => ctx.step(async () => "result2")
   *   ]
   * );
   * ```
   */
  parallel<TOutput>(
    name: string | undefined,
    branches: (
      | ParallelFunc<TOutput, TLogger>
      | NamedParallelBranch<TOutput, TLogger>
    )[],
    config?: ParallelConfig<TOutput>,
  ): DurablePromise<BatchResult<TOutput>>;

  /**
   * Executes multiple branches with durable operations in parallel with optional concurrency control
   * @param branches - Array of functions or named branches to execute in parallel (all must return same type)
   * @param config - Optional configuration for concurrency and completion behavior
   * @example
   * ```typescript
   * // Strict: all branches must return string
   * const results = await context.parallel<string>([
   *   async (ctx) => ctx.step(async () => "task1"),
   *   async (ctx) => ctx.step(async () => "task2")
   * ]);
   * ```
   */
  parallel<TOutput>(
    branches: (
      | ParallelFunc<TOutput, TLogger>
      | NamedParallelBranch<TOutput, TLogger>
    )[],
    config?: ParallelConfig<TOutput>,
  ): DurablePromise<BatchResult<TOutput>>;

  /**
   * Executes multiple branches with durable operations in parallel with optional concurrency control
   *
   * @remarks
   * This overload provides automatic type inference for heterogeneous return types.
   * When branches return different types, the result will be `BatchResult<T1 | T2 | ...>`.
   * Use the explicit type parameter overloads above for strict homogeneous type checking.
   *
   * @param name - Step name for tracking and debugging
   * @param branches - Array of functions or named branches to execute in parallel
   * @param config - Optional configuration for concurrency and completion behavior
   * @example
   * ```typescript
   * // Flexible: TypeScript infers union type automatically
   * const results = await context.parallel("parallel-operations", [
   *   async (ctx) => ctx.step(async () => ({ step1: "completed" })),
   *   async (ctx) => ctx.step(async () => "task 2 completed")
   * ]);
   * // results: BatchResult<{ step1: string } | string>
   * ```
   */
  parallel<Branches extends readonly unknown[]>(
    name: string | undefined,
    branches: Branches,
    config?: ParallelConfig<
      Branches[number] extends ParallelFunc<infer ReturnType, TLogger>
        ? ReturnType
        : Branches[number] extends NamedParallelBranch<
              infer ReturnType,
              TLogger
            >
          ? ReturnType
          : never
    >,
  ): DurablePromise<
    BatchResult<
      Branches[number] extends ParallelFunc<infer ReturnType, TLogger>
        ? ReturnType
        : Branches[number] extends NamedParallelBranch<
              infer ReturnType,
              TLogger
            >
          ? ReturnType
          : never
    >
  >;

  /**
   * Executes multiple branches with durable operations in parallel with optional concurrency control
   *
   * @remarks
   * This overload provides automatic type inference for heterogeneous return types.
   * When branches return different types, the result will be `BatchResult<T1 | T2 | ...>`.
   * Use the explicit type parameter overload above for strict homogeneous type checking.
   *
   * @param branches - Array of functions or named branches to execute in parallel
   * @param config - Optional configuration for concurrency and completion behavior
   * @example
   * ```typescript
   * // Flexible: TypeScript infers union type automatically
   * const results = await context.parallel([
   *   async (ctx) => ctx.step(async () => ({ step1: "completed" })),
   *   async (ctx) => ctx.step(async () => "task 2 completed")
   * ]);
   * // results: BatchResult<{ step1: string } | string>
   * ```
   */
  parallel<Branches extends readonly unknown[]>(
    branches: Branches,
    config?: ParallelConfig<
      Branches[number] extends ParallelFunc<infer ReturnType, TLogger>
        ? ReturnType
        : Branches[number] extends NamedParallelBranch<
              infer ReturnType,
              TLogger
            >
          ? ReturnType
          : never
    >,
  ): DurablePromise<
    BatchResult<
      Branches[number] extends ParallelFunc<infer ReturnType, TLogger>
        ? ReturnType
        : Branches[number] extends NamedParallelBranch<
              infer ReturnType,
              TLogger
            >
          ? ReturnType
          : never
    >
  >;

  promise: {
    /**
     * Waits for all promises to resolve and returns an array of all results
     *
     * @remarks
     * **Await the returned promise right away.** The combinator claims its
     * operation ID when it is called, like `step`. Prefer `map()` or
     * `parallel()` with `completionConfig` for completion policies,
     * concurrency control and durability.
     *
     * **Every member must be a durable operation** (`step`, `wait`,
     * `runInChildContext`, and so on). On replay, a plain promise member is
     * created again, so its value can differ from the first run.
     *
     * **IMPORTANT**: Promise combinators accept already-created promises that start executing immediately.
     * They cannot control concurrency, implement completion policies, or provide durability.
     *
     * **Consider using `map()` or `parallel()` instead if you need:**
     * - Concurrency control (limit simultaneous executions)
     * - Completion policies (minSuccessful, toleratedFailureCount)
     * - Durability (survive Lambda timeouts and resume from checkpoints)
     * - Per-item retry strategies
     * - Progress tracking for long-running operations
     *
     * **Use promise combinators only for:**
     * - Fast, in-memory operations (less than a few seconds)
     * - Operations that must all start immediately
     * - Simple coordination of already-running promises
     *
     * @param name - Step name for tracking and debugging
     * @param promises - Array of promises to wait for (already executing)
     * @example
     * ```typescript
     * // ❌ All promises start immediately - no concurrency control
     * const [user, posts, comments] = await context.promise.all(
     *   "fetch-user-data",
     *   [
     *     fetchUser(userId),        // Already running
     *     fetchUserPosts(userId),   // Already running
     *     fetchUserComments(userId) // Already running
     *   ]
     * );
     *
     * // ✅ Better: Use map() for controlled, durable execution
     * const results = await context.map(
     *   [userId, userId, userId],
     *   async (ctx, id, index) => {
     *     if (index === 0) return fetchUser(id);
     *     if (index === 1) return fetchUserPosts(id);
     *     return fetchUserComments(id);
     *   },
     *   { maxConcurrency: 2 } // Control concurrency, survives timeouts
     * );
     * ```
     */
    all<TOutput>(
      name: string | undefined,
      promises: DurablePromise<TOutput>[],
    ): DurablePromise<TOutput[]>;

    /**
     * Waits for all promises to resolve and returns an array of all results
     *
     * @remarks
     * **Await the returned promise right away.** The combinator claims its
     * operation ID when it is called, like `step`. Prefer `map()` or
     * `parallel()` with `completionConfig` for completion policies,
     * concurrency control and durability.
     *
     * **Every member must be a durable operation** (`step`, `wait`,
     * `runInChildContext`, and so on). On replay, a plain promise member is
     * created again, so its value can differ from the first run.
     *
     * **IMPORTANT**: Promises start executing immediately when created. Consider using `map()` or `parallel()`
     * for concurrency control, durability, and completion policies. See the named overload for details.
     *
     * @param promises - Array of promises to wait for (already executing)
     * @example
     * ```typescript
     * // ❌ Limited: No concurrency control or durability
     * const results = await context.promise.all([
     *   fetchUser(userId),
     *   fetchUserPosts(userId)
     * ]);
     *
     * // ✅ Better: Use parallel() for durable execution
     * const results = await context.parallel([
     *   async (ctx) => ctx.step(async () => fetchUser(userId)),
     *   async (ctx) => ctx.step(async () => fetchUserPosts(userId))
     * ]);
     * ```
     */
    all<TOutput>(
      promises: DurablePromise<TOutput>[],
    ): DurablePromise<TOutput[]>;

    /**
     * Waits for all promises to settle (resolve or reject) and returns results with status
     *
     * @remarks
     * **Await the returned promise right away.** The combinator claims its
     * operation ID when it is called, like `step`. Prefer `map()` or
     * `parallel()` with `completionConfig` for completion policies,
     * concurrency control and durability.
     *
     * **Every member must be a durable operation** (`step`, `wait`,
     * `runInChildContext`, and so on). On replay, a plain promise member is
     * created again, so its value can differ from the first run.
     *
     * **IMPORTANT**: Promise combinators accept already-created promises that start executing immediately.
     * Consider using `map()` or `parallel()` with completion policies for better control over failure handling.
     *
     * @param name - Step name for tracking and debugging
     * @param promises - Array of promises to wait for (already executing)
     * @example
     * ```typescript
     * // ❌ All promises start immediately
     * const results = await context.promise.allSettled(
     *   "fetch-all-data",
     *   [
     *     fetchUser(userId),
     *     fetchUserPosts(userId),
     *     fetchUserComments(userId)
     *   ]
     * );
     *
     * // ✅ Better: Use map() with completion config
     * const results = await context.map(
     *   [userId, userId, userId],
     *   async (ctx, id, index) => {
     *     // Fetch different data based on index
     *   },
     *   {
     *     completionConfig: {
     *       minSuccessful: 2, // Stop early if 2 succeed
     *       toleratedFailureCount: 1
     *     }
     *   }
     * );
     * ```
     */
    allSettled<TOutput>(
      name: string | undefined,
      promises: DurablePromise<TOutput>[],
    ): DurablePromise<PromiseSettledResult<TOutput>[]>;

    /**
     * Waits for all promises to settle (resolve or reject) and returns results with status
     *
     * @remarks
     * **Await the returned promise right away.** The combinator claims its
     * operation ID when it is called, like `step`. Prefer `map()` or
     * `parallel()` with `completionConfig` for completion policies,
     * concurrency control and durability.
     *
     * **Every member must be a durable operation** (`step`, `wait`,
     * `runInChildContext`, and so on). On replay, a plain promise member is
     * created again, so its value can differ from the first run.
     *
     * **IMPORTANT**: Promises start executing immediately. Consider using `map()` or `parallel()`
     * for better failure handling and durability. See the named overload for details.
     *
     * @param promises - Array of promises to wait for (already executing)
     */
    allSettled<TOutput>(
      promises: DurablePromise<TOutput>[],
    ): DurablePromise<PromiseSettledResult<TOutput>[]>;

    /**
     * Waits for the first promise to resolve successfully, ignoring rejections until all fail
     *
     * @remarks
     * **Await the returned promise right away.** The combinator claims its
     * operation ID when it is called, like `step`. Prefer `map()` or
     * `parallel()` with `completionConfig` for completion policies,
     * concurrency control and durability.
     *
     * **Every member must be a durable operation** (`step`, `wait`,
     * `runInChildContext`, and so on). On replay, only the recorded winner is
     * awaited again, and the other members are not raced. A plain promise
     * winner, such as a timeout, runs again, and the replay hangs if it never
     * settles again.
     *
     * **IMPORTANT**: Promise combinators accept already-created promises that start executing immediately.
     * All promises race simultaneously with no control over execution order or resource usage.
     *
     * **Consider using `parallel()` with completion policies instead** for controlled racing with durability.
     *
     * @param name - Step name for tracking and debugging
     * @param promises - Array of promises to race (already executing)
     * @example
     * ```typescript
     * // ❌ All sources queried immediately
     * const userData = await context.promise.any(
     *   "fetch-from-any-source",
     *   [
     *     fetchFromPrimaryDB(userId),
     *     fetchFromSecondaryDB(userId),
     *     fetchFromCache(userId)
     *   ]
     * );
     *
     * // ✅ Better: Use parallel() with early completion.
     * // Pass the step signal, so the losing fetches stop when one succeeds.
     * const result = await context.parallel(
     *   [
     *     async (ctx) => ctx.step(async (s) => fetchFromPrimaryDB(userId, s.signal)),
     *     async (ctx) => ctx.step(async (s) => fetchFromSecondaryDB(userId, s.signal)),
     *     async (ctx) => ctx.step(async (s) => fetchFromCache(userId, s.signal))
     *   ],
     *   {
     *     completionConfig: { minSuccessful: 1 } // Stop after first success
     *   }
     * );
     * ```
     */
    any<TOutput>(
      name: string | undefined,
      promises: DurablePromise<TOutput>[],
    ): DurablePromise<TOutput>;

    /**
     * Waits for the first promise to resolve successfully, ignoring rejections until all fail
     *
     * @remarks
     * **Await the returned promise right away.** The combinator claims its
     * operation ID when it is called, like `step`. Prefer `map()` or
     * `parallel()` with `completionConfig` for completion policies,
     * concurrency control and durability.
     *
     * **Every member must be a durable operation** (`step`, `wait`,
     * `runInChildContext`, and so on). On replay, only the recorded winner is
     * awaited again, and the other members are not raced. A plain promise
     * winner, such as a timeout, runs again, and the replay hangs if it never
     * settles again.
     *
     * **IMPORTANT**: Promises start executing immediately. Consider using `parallel()` with
     * `minSuccessful: 1` for durable racing. See the named overload for details.
     *
     * @param promises - Array of promises to race (already executing)
     */
    any<TOutput>(promises: DurablePromise<TOutput>[]): DurablePromise<TOutput>;

    /**
     * Returns the result of the first promise to settle (resolve or reject)
     *
     * @remarks
     * **Await the returned promise right away.** The combinator claims its
     * operation ID when it is called, like `step`. Prefer `map()` or
     * `parallel()` with `completionConfig` for completion policies,
     * concurrency control and durability.
     *
     * **Every member must be a durable operation** (`step`, `wait`,
     * `runInChildContext`, and so on). On replay, only the recorded winner is
     * awaited again, and the other members are not raced. A plain promise
     * winner, such as a timeout, runs again, and the replay hangs if it never
     * settles again.
     *
     * **IMPORTANT**: Promise combinators accept already-created promises that start executing immediately.
     * All promises race simultaneously with no control over execution.
     *
     * **Use promise.race() only for:**
     * - Racing durable operations against a durable timeout or deadline
     * - Simple coordination of already-running operations
     *
     * **For durable racing with control, use `parallel()` with `minSuccessful: 1`**
     *
     * @param name - Step name for tracking and debugging
     * @param promises - Array of promises to race (already executing)
     * @example
     * ```typescript
     * // ✅ Good use case: Racing a step against a durable timeout.
     * // Both members are durable operations, so replay returns the same winner.
     * const result = await context.promise.race(
     *   "fetch-with-timeout",
     *   [
     *     context.step("fetch", async () => fetchFromAPI(userId)),
     *     context.runInChildContext("timeout", async (childCtx) => {
     *       await childCtx.wait({ seconds: 5 });
     *       throw new Error("Timeout");
     *     }),
     *   ]
     * );
     * ```
     */
    race<TOutput>(
      name: string | undefined,
      promises: DurablePromise<TOutput>[],
    ): DurablePromise<TOutput>;

    /**
     * Returns the result of the first promise to settle (resolve or reject)
     *
     * @remarks
     * **Await the returned promise right away.** The combinator claims its
     * operation ID when it is called, like `step`. Prefer `map()` or
     * `parallel()` with `completionConfig` for completion policies,
     * concurrency control and durability.
     *
     * **Every member must be a durable operation** (`step`, `wait`,
     * `runInChildContext`, and so on). On replay, only the recorded winner is
     * awaited again, and the other members are not raced. A plain promise
     * winner, such as a timeout, runs again, and the replay hangs if it never
     * settles again.
     *
     * **IMPORTANT**: Promises start executing immediately. Use only for simple timeout patterns.
     * See the named overload for details.
     *
     * @param promises - Array of promises to race (already executing)
     */
    race<TOutput>(promises: DurablePromise<TOutput>[]): DurablePromise<TOutput>;
  };

  /**
   * Configures logger behavior for this context
   *
   * @param config - Logger configuration options
   * @example
   * ```typescript
   * // Set custom logger
   * const customLogger = {
   *   log: (level, message, data, error) => console.log(`[${level}] ${message}`, data),
   *   error: (message, error, data) => console.error(message, error, data),
   *   warn: (message, data) => console.warn(message, data),
   *   info: (message, data) => console.info(message, data),
   *   debug: (message, data) => console.debug(message, data)
   * };
   * context.configureLogger({ customLogger });
   *
   * // Disable mode-aware logging to see logs during replay
   * context.configureLogger({ modeAware: false });
   *
   * // Both together
   * context.configureLogger({
   *   customLogger,
   *   modeAware: false
   * });
   * ```
   */
  configureLogger(config: LoggerConfig<TLogger>): void;

  /**
   * Configures default serdes behavior for all operations on this context.
   *
   * - `defaultSerdes` applies to: step, runInChildContext, invoke, waitForCondition.
   *   An invoke sends its payload to the invoked function as the event and reads
   *   the function's plain JSON result. If the default is not plain JSON (for
   *   example `createFileSystemSerdes`), set `payloadSerdes` and `resultSerdes`
   *   on the invoke call to a plain JSON serdes.
   * - `defaultCallbackDeserializer` applies to: createCallback, waitForCallback.
   *   If omitted, callbacks always use the built-in passthrough (raw string) deserializer,
   *   regardless of whether defaultSerdes is set. Must be set explicitly to opt-in.
   *
   * Per-operation `serdes` options always take precedence over these defaults.
   *
   * When `defaultCallbackDeserializer` is a `createFileSystemSerdes` serdes, the
   * callback sender must send `{"data": "<JSON>"}`. A `{"file": "<path>"}` result is
   * read from the path that the serdes builds for the callback operation, not from the
   * path in the result.
   *
   * @param config - Serdes configuration options
   * @example
   * ```typescript
   * // Steps, child contexts, invokes and waitForCondition use filesystem serdes.
   * // An invoke target reads plain JSON, so pass plain JSON payloadSerdes and
   * // resultSerdes on the invoke call when the default is filesystem serdes.
   * context.configureSerdes({ defaultSerdes: createFileSystemSerdes("/mnt/s3") });
   *
   * // Opt-in: both steps and callbacks use filesystem serdes
   * const fsSerdes = createFileSystemSerdes("/mnt/s3");
   * context.configureSerdes({ defaultSerdes: fsSerdes, defaultCallbackDeserializer: fsSerdes });
   * ```
   */
  configureSerdes(config: SerdesConfig): void;
}
