import { OperationType } from "./types/wire";
import type { Context } from "aws-lambda";
import { EventEmitter } from "events";
import { createDurableContext } from "./context/durable-context/durable-context";
import { CheckpointManager } from "./utils/checkpoint/checkpoint-manager";

import { initializeExecutionContext } from "./context/execution-context/execution-context";
import { SerdesFailedError } from "./errors/serdes-errors/serdes-errors";
import { InvocationDeadlineError } from "./errors/invocation-deadline-error/invocation-deadline-error";
import { MAX_TIMER_DELAY_MS } from "./utils/constants/constants";
import { isUnrecoverableInvocationError } from "./errors/unrecoverable-error/unrecoverable-error";
import { isNonRetryableCustomerError } from "./errors/non-retryable-errors";
import {
  TerminationReason,
  type TerminationResponse,
  classifyTermination,
} from "./termination-manager/types";
import { resolveRootPreserveChildDepth } from "./utils/child-operations-depth/child-operations-depth";
import {
  validateDurableExecutionConfig,
  validateTransportConfig,
} from "./config-validation/config-validation";
import {
  DurableExecutionClientErrorScope,
  isDurableExecutionClientError,
} from "./errors/durable-execution-client-error/durable-execution-client-error";

import {
  type DurableLogger,
  type DurableExecutionInvocationInput,
  type DurableExecutionInvocationOutput,
  DurableExecutionMode,
  type ExecutionContext,
  InvocationStatus,
} from "./types";
import { log } from "./utils/logger/logger";
import { createErrorObjectFromError } from "./utils/error-object/error-object";
import { runWithRootContext } from "./utils/context-tracker/context-tracker";
import { createDefaultLogger } from "./utils/logger/default-logger";
import type {
  DurableExecutionConfig,
  DurableExecutionHandler,
  DurableLambdaHandler,
} from "./types/durable-execution";
import { createInvocationPluginRunner } from "./utils/plugin/plugin-factory";
import { loadConfiguredPlugins } from "./utils/plugin/plugin-loader";
import { toOperationInfoMap } from "./utils/operation/operation";
import {
  type DurableInstrumentationPlugin,
  type DurableInstrumentationPluginFactory,
  type InvocationBaseInfo,
  type InvocationInfo,
  type OperationInfo,
  PluginInvocationStatus,
} from "./types/plugin";

// Lambda synchronous response size limit (6 MB). It is compared against the
// whole serialized response envelope, so no envelope allowance is subtracted.
const LAMBDA_RESPONSE_SIZE_LIMIT = 6 * 1024 * 1024;

async function runHandler<
  Input,
  Output,
  Logger extends DurableLogger = DurableLogger,
>(
  event: DurableExecutionInvocationInput,
  context: Context,
  executionContext: ExecutionContext,
  durableExecutionMode: DurableExecutionMode,
  checkpointToken: string,
  handler: DurableExecutionHandler<Input, Output, Logger>,
  pluginFactories: readonly DurableInstrumentationPluginFactory[],
  config: DurableExecutionConfig | undefined,
): Promise<DurableExecutionInvocationOutput> {
  // Extract customerHandlerEvent early so it's available for plugins in onInvocationStart
  const initialExecutionEvent = Object.values(executionContext._stepData)[0];
  const customerHandlerEvent = JSON.parse(
    initialExecutionEvent?.ExecutionDetails?.InputPayload ?? "{}",
  );

  const allOperations = toOperationInfoMap(executionContext._stepData);
  const updatedOperationIds = event.UpdatedOperationIds ?? [];
  const updatedOperations: Record<string, OperationInfo> = {};
  for (const id of updatedOperationIds) {
    if (allOperations[id]) {
      updatedOperations[id] = allOperations[id];
    }
  }

  const invocationBaseInfo: InvocationBaseInfo = {
    requestId: executionContext.requestId,
    executionArn: executionContext.durableExecutionArn,
    executionInput: customerHandlerEvent,
    operations: allOperations,
    executionStartTimestamp: initialExecutionEvent?.StartTimestamp ?? undefined,
  };

  let runtimeTraceInfo: Pick<InvocationInfo, "xRayTraceId"> = {};
  // Factories need the same safe carrier snapshot as invocation hooks. Without
  // any configured factory, optional instrumentation metadata is never read.
  if (pluginFactories.length > 0) {
    try {
      const xRayTraceId = (context as Context & { xRayTraceId?: string })
        .xRayTraceId;
      if (xRayTraceId !== undefined || "xRayTraceId" in context) {
        runtimeTraceInfo = { xRayTraceId: xRayTraceId ?? "" };
      }
    } catch {
      // Optional runtime getters/proxies must not fail the handler or cause
      // another invocation's process-wide header to be used as a fallback.
      runtimeTraceInfo = { xRayTraceId: "" };
    }
  }
  const invocationInfo: InvocationInfo = {
    ...invocationBaseInfo,
    isFirstInvocation:
      durableExecutionMode === DurableExecutionMode.ExecutionMode,
    updatedOperations,
    ...runtimeTraceInfo,
  };

  // One plugin instance per configured factory, per invocation, held only in this
  // local. Built here because this is the first point at which the invocation is
  // fully described, and still before any hook fires or any durable operation
  // runs -- so a plugin can take its identity from the same `invocationInfo`
  // object that `onInvocationStart` receives below. The SDK keeps no module state
  // and no map keyed by execution, so nothing survives into the next invocation
  // or leaks into a concurrent one sharing this execution environment.
  let plugin: DurableInstrumentationPlugin;
  try {
    plugin = createInvocationPluginRunner(pluginFactories, invocationInfo, {
      getRemainingTimeMs: executionContext.getRemainingTimeMs,
      logger: createDefaultLogger(executionContext),
    });
  } catch (error) {
    // Conflicting plugins fail like a load-time conflict: no hooks, no handler.
    logPluginLoadFailure(error, event, context);
    return {
      Status: InvocationStatus.FAILED,
      Error: createErrorObjectFromError(error),
    };
  }

  // Create checkpoint manager and step data emitter
  const stepDataEmitter = new EventEmitter();
  const checkpointManager = new CheckpointManager(
    executionContext.durableExecutionArn,
    executionContext._stepData,
    executionContext.durableExecutionClient,
    executionContext.terminationManager,
    checkpointToken,
    stepDataEmitter,
    createDefaultLogger(
      executionContext,
      plugin.enrichLogContext?.bind(plugin),
    ),
    new Set<string>(),
    plugin,
    executionContext.requestId,
    executionContext.getRemainingTimeMs,
  );

  await plugin.onInvocationStart?.(invocationInfo);

  // Reject invalid configuration before running the handler. It's a non-retryable
  // error and no durable operations have started yet, so fail fast: return FAILED
  // without invoking the user handler. We return FAILED (rather than throw) so
  // Lambda does not retry a permanently-broken configuration.
  //
  // The execution context already exists by this point, so a check that must precede
  // transport construction cannot live here -- see validateTransportConfig, which runs
  // earlier for that reason.
  const configError = validateDurableExecutionConfig(config);
  if (configError) {
    const error = new Error(configError);
    await plugin.onInvocationEnd?.({
      ...invocationBaseInfo,
      status: PluginInvocationStatus.FAILED,
      executionInput: customerHandlerEvent,
      executionError: error,
      executionResult: undefined,
      operations: allOperations,
    });
    return {
      Status: InvocationStatus.FAILED,
      Error: createErrorObjectFromError(error),
    };
  }

  // Aborted when the invocation terminates. Every context links its signal to
  // this one, so every running step sees the abort (StepContext.signal). It is
  // aborted after setTerminating, so a step that stops on it cannot checkpoint.
  const terminated = new AbortController();

  // Set the checkpoint terminating callback on the termination manager
  executionContext.terminationManager.setCheckpointTerminatingCallback(() => {
    checkpointManager.setTerminating();
    terminated.abort();
  });

  const durableExecution = {
    checkpointManager,
    stepDataEmitter,
    plugin,
    setTerminating: (): void => checkpointManager.setTerminating(),
    defaultStepSemantics: config?.defaultStepSemantics,
    defaultRetryStrategy: config?.defaultRetryStrategy,
  };

  // Config was validated above; map childOperationsDepth to the root budget.
  const rootPreserveChildDepth = resolveRootPreserveChildDepth(
    config?.pluginsConfig?.childOperationsDepth,
  );

  const durableContext = createDurableContext<Logger>(
    executionContext,
    context,
    durableExecutionMode,
    // Default logger may not have the same type as Logger, but we should always provide a default logger even if the user overrides it
    createDefaultLogger(
      undefined,
      plugin.enrichLogContext?.bind(plugin),
    ) as Logger,
    undefined,
    durableExecution,
    undefined,
    rootPreserveChildDepth,
    terminated.signal,
  );

  const executeInvocation =
    async (): Promise<DurableExecutionInvocationOutput> => {
      // The answer for every suspend: the invocation is done for now and the execution
      // continues on a later invocation. The error, when there is one, is reported to plugins
      // but not to the service, which records no outcome from a suspended invocation.
      const answerPending = async (
        executionError?: Error,
      ): Promise<DurableExecutionInvocationOutput> => {
        await plugin.onInvocationEnd?.({
          ...invocationBaseInfo,
          status: PluginInvocationStatus.PENDING,
          executionInput: customerHandlerEvent,
          executionResult: undefined,
          executionError,
          operations: toOperationInfoMap(executionContext._stepData),
        });

        return {
          Status: InvocationStatus.PENDING,
        };
      };

      const answerFailed = async (
        error: Error,
      ): Promise<DurableExecutionInvocationOutput> => {
        const response = {
          Status: InvocationStatus.FAILED,
          Error: createErrorObjectFromError(error),
        };
        await plugin.onInvocationEnd?.({
          ...invocationBaseInfo,
          status: PluginInvocationStatus.FAILED,
          executionInput: customerHandlerEvent,
          executionError: error,
          executionResult: undefined,
          operations: toOperationInfoMap(executionContext._stepData),
        });
        return response;
      };

      try {
        log("🎯", "Starting handler execution", () => ({
          handlerEvent: customerHandlerEvent,
        }));
        let handlerPromiseResolved = false;
        let terminationPromiseResolved = false;
        /**
         * The termination details, once a termination has happened. Read after the race as
         * well as inside it: a termination can arrive while the checkpoint queue drains, so
         * the handler can win the race and still leave the invocation unable to report its
         * outcome.
         */
        let termination: TerminationResponse | undefined;

        const handlerPromise = runWithRootContext(
          {
            executionArn: executionContext.durableExecutionArn,
            requestId: executionContext.requestId,
            tenantId: executionContext.tenantId,
            enrichLogContext: plugin.enrichLogContext?.bind(plugin),
          },
          () => handler(customerHandlerEvent, durableContext),
        ).then((result) => {
          handlerPromiseResolved = true;
          log("🏆", "Handler promise resolved first!");
          return ["handler", result] as const;
        });

        const terminationPromise = executionContext.terminationManager
          .getTerminationPromise()
          .then((result) => {
            terminationPromiseResolved = true;
            termination = result;
            log("💥", "Termination promise resolved first!");
            // Set checkpoint manager as terminating when termination starts
            durableExecution.setTerminating();
            return ["termination", result] as const;
          });

        // Set up a timeout to log the state of promises after a short delay
        setTimeout(() => {
          log("⏱️", "Promise race status check:", {
            handlerResolved: handlerPromiseResolved,
            terminationResolved: terminationPromiseResolved,
          });
        }, 500);

        const [resultType, result] = await Promise.race([
          handlerPromise,
          terminationPromise,
        ]);

        log("🏁", "Promise race completed with:", {
          resultType,
        });

        // Wait for all pending checkpoints to complete
        try {
          await durableExecution.checkpointManager.waitForQueueCompletion();
          log("✅", "All pending checkpoints completed");
        } catch (error) {
          log("⚠️", "Error waiting for checkpoint completion:", error);
        }

        /**
         * The invocation's answer when it cannot report the handler's outcome, or `undefined`
         * when it can.
         *
         * Read on every exit, including the ones the handler won. A termination, or a
         * withdrawn token, can arrive while the checkpoint queue drains. Reporting SUCCEEDED
         * or FAILED then claims an outcome the service will not record.
         *
         * The order of the cases matters.
         *
         * 1. A withdrawn token comes first. The service accepts nothing further from this
         *    invocation, so an error it reported would not be recorded either, and a Lambda
         *    retry would present the same withdrawn token and get nowhere. PENDING ends the
         *    invocation, and the next one replays.
         * 2. A checkpoint failure throws its classified error. That class decides whether
         *    Lambda retries the invocation or the execution fails.
         * 3. A serdes failure throws SerdesFailedError, and a passed deadline throws
         *    InvocationDeadlineError. Both are invocation errors, so Lambda retries.
         * 4. Every other reason is decided by its class. A suspend answers PENDING. A fault
         *    answers FAILED and carries the error. See TERMINATION_CLASS.
         */
        const answerWhenOutcomeCannotBeReported = async (): Promise<
          DurableExecutionInvocationOutput | undefined
        > => {
          if (durableExecution.checkpointManager.isCheckpointTokenRevoked()) {
            log(
              "🛑",
              "Checkpoint token withdrawn - answering PENDING",
              termination ? { reason: termination.reason } : {},
            );
            return await answerPending(termination?.error);
          }

          if (!termination) {
            return undefined;
          }

          if (termination.reason === TerminationReason.CHECKPOINT_FAILED) {
            log("🛑", "Checkpoint failed - handling termination");
            // checkpoint.ts always provides classified error
            throw termination.error;
          }

          if (termination.reason === TerminationReason.SERDES_FAILED) {
            log("🛑", "Serdes failed - terminating Lambda execution");
            throw new SerdesFailedError(termination.message);
          }

          // An invocation error, so Lambda retries the invocation. PENDING is wrong when the
          // timer fires just before Lambda's own timeout: a running step is not a pending
          // operation, and the service rejects PENDING without one. FAILED would fail the
          // execution.
          if (
            termination.reason === TerminationReason.INVOCATION_DEADLINE_PASSED
          ) {
            log(
              "🛑",
              "Invocation deadline passed - terminating Lambda execution",
            );
            throw new InvocationDeadlineError();
          }

          if (classifyTermination(termination.reason) === "suspend") {
            log("🛑", "Returning termination response", {
              reason: termination.reason,
            });
            return await answerPending(termination.error);
          }

          const error = termination.error ?? new Error(termination.message);
          log(
            "🛑",
            `Terminated with ${termination.reason} - returning FAILED status`,
            {
              message: termination.message,
            },
          );
          return await answerFailed(error);
        };

        const answer = await answerWhenOutcomeCannotBeReported();
        if (answer) {
          return answer;
        }

        // Nothing above overrode the handler, so no termination is outstanding, and the race
        // was won by the handler. This guard states that rather than assuming it.
        if (resultType !== "handler") {
          throw new Error(
            `Unhandled termination reason: ${String(termination?.reason)}`,
          );
        }

        log("✅", "Returning normal completion response");
        // Stringify the result once to avoid multiple JSON.stringify calls.
        // The runtime serializes the response envelope again, so measure that
        // final envelope rather than the result string.
        const serializedResult = JSON.stringify(result);
        const serializedResponse = JSON.stringify({
          Status: InvocationStatus.SUCCEEDED,
          Result: serializedResult,
        });
        const serializedSize = new TextEncoder().encode(
          serializedResponse,
        ).length;

        // Check if the response size exceeds the Lambda limit
        // Note: JSON.stringify(undefined) returns undefined, so we need to handle that case
        if (serializedResult && serializedSize > LAMBDA_RESPONSE_SIZE_LIMIT) {
          log(
            "📦",
            `Response size (${serializedSize} bytes) exceeds Lambda limit (${LAMBDA_RESPONSE_SIZE_LIMIT} bytes). Checkpointing result.`,
          );

          // Create a checkpoint to save the large result
          const stepId = `execution-result-${Date.now()}`;

          try {
            // Reports whether the service accepted the update rather than waiting for a
            // promise another path settles. This caller is past the race above, so a
            // termination cannot end its wait, and the manager leaves the callers of an
            // update it never sent unresolved.
            const outcome =
              await durableExecution.checkpointManager.checkpointExecutionResult(
                stepId,
                {
                  Id: stepId,
                  Action: "SUCCEED",
                  Type: OperationType.EXECUTION,
                  Payload: serializedResult, // Reuse the already serialized result
                },
              );

            // The manager could not send it: it was already terminating, the token was
            // already withdrawn, or the queue was cleared before the update went out. So the
            // execution has no result, and the termination decides the answer. The next
            // invocation replays and produces the result again.
            if (outcome === "abandoned") {
              const abandonedAnswer = await answerWhenOutcomeCannotBeReported();
              if (abandonedAnswer) {
                return abandonedAnswer;
              }
              // No termination explains the abandonment, which should not happen. Failing
              // the invocation is the answer that does not claim a result the execution
              // does not have.
              throw new Error(
                "Execution result was not checkpointed and no termination was recorded",
              );
            }

            // Accepted, so the execution is recorded as finished. That holds even if a
            // termination arrived while the update was in flight, so nothing below consults
            // the termination.
            log("✅", "Large result successfully checkpointed");

            // Wait for any pending checkpoints to complete before returning
            try {
              await durableExecution.checkpointManager.waitForQueueCompletion();
            } catch (waitError) {
              log(
                "⚠️",
                "Error waiting for checkpoint queue completion:",
                waitError,
              );
              // Continue anyway - the checkpoint will be retried on next invocation
            }

            await plugin.onInvocationEnd?.({
              ...invocationBaseInfo,
              status: PluginInvocationStatus.SUCCEEDED,
              executionInput: customerHandlerEvent,
              executionResult: result,
              executionError: undefined,
              operations: toOperationInfoMap(executionContext._stepData),
            });

            // Return a response indicating the result was checkpointed
            return {
              Status: InvocationStatus.SUCCEEDED,
              Result: "",
            };
          } catch (checkpointError) {
            log("❌", "Failed to checkpoint large result:", checkpointError);
            // Re-throw - checkpoint.ts always classifies errors before terminating
            throw checkpointError;
          }
        }

        // If response size is acceptable, return the response
        // Wait for any pending checkpoints to complete before returning
        try {
          await durableExecution.checkpointManager.waitForQueueCompletion();
        } catch (waitError) {
          log("⚠️", "Error waiting for checkpoint queue completion:", waitError);
          // Continue anyway - the checkpoint will be retried on next invocation
        }

        // A termination, or a withdrawn token, can arrive while this last queue drain runs.
        const lateAnswer = await answerWhenOutcomeCannotBeReported();
        if (lateAnswer) {
          return lateAnswer;
        }

        await plugin.onInvocationEnd?.({
          ...invocationBaseInfo,
          status: PluginInvocationStatus.SUCCEEDED,
          executionInput: customerHandlerEvent,
          executionResult: result,
          executionError: undefined,
          operations: toOperationInfoMap(executionContext._stepData),
        });

        return {
          Status: InvocationStatus.SUCCEEDED,
          Result: serializedResult,
        };
      } catch (error) {
        log("❌", "Handler threw an error:", error);

        // Check if this is an unrecoverable invocation error (includes checkpoint invocation failures)
        // A withdrawn token comes first. Rethrowing makes Lambda retry the invocation, and
        // that retry receives the same withdrawn token in its event, so its first checkpoint
        // is rejected and it rethrows again. Suspending ends the invocation instead, and the
        // service starts the next one with a token of its own.
        if (
          isUnrecoverableInvocationError(error) &&
          durableExecution.checkpointManager.isCheckpointTokenRevoked()
        ) {
          log(
            "🛑",
            "Unrecoverable invocation error after the token was withdrawn - answering PENDING",
          );
          return await answerPending(error);
        }

        if (isUnrecoverableInvocationError(error)) {
          log(
            "🛑",
            "Unrecoverable invocation error - terminating Lambda execution",
          );
          await plugin.onInvocationEnd?.({
            ...invocationBaseInfo,
            status: PluginInvocationStatus.RETRYING,
            executionInput: customerHandlerEvent,
            executionError: error,
            executionResult: undefined,
            operations: toOperationInfoMap(executionContext._stepData),
          });
          throw error; // Re-throw the error to terminate Lambda execution
        }

        // Wait for any pending checkpoints to complete before returning error
        try {
          await durableExecution.checkpointManager.waitForQueueCompletion();
        } catch (waitError) {
          log("⚠️", "Error waiting for checkpoint queue completion:", waitError);
          // Continue anyway - the checkpoint will be retried on next invocation
        }

        // The handler threw, but a checkpoint queued before the throw can fail while the
        // queue drains, for example the SUCCEED of an AtLeastOnceAsync step. If the failure
        // ends only this invocation, FAILED would end the execution without that update.
        // Rethrowing the classified checkpoint error lets Lambda retry the invocation. A
        // failure that ends the execution, such as a validation error, still answers FAILED.
        if (
          executionContext.terminationManager.isTerminationRequested() &&
          !durableExecution.checkpointManager.isCheckpointTokenRevoked()
        ) {
          const lateTermination =
            await executionContext.terminationManager.getTerminationPromise();
          if (
            lateTermination.reason === TerminationReason.CHECKPOINT_FAILED &&
            isUnrecoverableInvocationError(lateTermination.error)
          ) {
            log("🛑", "Checkpoint failed after the handler threw");
            // As on the invocation-error path above, plugins hear RETRYING once before the
            // rethrow, so they drain their work and flush telemetry.
            await plugin.onInvocationEnd?.({
              ...invocationBaseInfo,
              status: PluginInvocationStatus.RETRYING,
              executionInput: customerHandlerEvent,
              executionError: lateTermination.error,
              executionResult: undefined,
              operations: toOperationInfoMap(executionContext._stepData),
            });
            throw lateTermination.error;
          }
        }

        // The handler threw. A withdrawn token means the service records neither that error
        // nor anything else from this invocation, so the invocation suspends instead. The
        // error still reaches plugins.
        if (durableExecution.checkpointManager.isCheckpointTokenRevoked()) {
          log("🛑", "Checkpoint token withdrawn - answering PENDING");
          return await answerPending(
            error instanceof Error ? error : new Error(String(error)),
          );
        }

        await plugin.onInvocationEnd?.({
          ...invocationBaseInfo,
          status: PluginInvocationStatus.FAILED,
          executionInput: customerHandlerEvent,
          executionError:
            error instanceof Error ? error : new Error(String(error)),
          executionResult: undefined,
          operations: toOperationInfoMap(executionContext._stepData),
        });

        return {
          Status: InvocationStatus.FAILED,
          Error: createErrorObjectFromError(error),
        };
      }
    };

  // Terminates the invocation when its deadline passes. On Lambda Managed Instances a timeout
  // does not stop the code that runs, so without this the SDK keeps checkpointing and starting
  // operations for an invocation that Lambda has already answered. Termination aborts the
  // signal of every running step, stops checkpoints, and refuses new operations.
  //
  // The context decides whether the deadline passed, not the timer. So when the timer fires,
  // the remaining time is read again, and the timer is set again while time is left. A timer
  // can fire before the context's deadline: fake timers advance it, and the local test
  // runner's context reports a constant remaining time. Each delay is capped at the
  // setTimeout limit, because setTimeout turns a larger delay into 1 ms. A reading of
  // Infinity means no deadline, so no timer is set.
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const watchDeadline = (): void => {
    const remainingTimeMs = executionContext.getRemainingTimeMs();
    if (!Number.isFinite(remainingTimeMs)) {
      return;
    }
    if (remainingTimeMs > 0) {
      deadlineTimer = setTimeout(
        watchDeadline,
        Math.min(remainingTimeMs, MAX_TIMER_DELAY_MS),
      );
      return;
    }
    executionContext.terminationManager.terminate({
      reason: TerminationReason.INVOCATION_DEADLINE_PASSED,
      message: "Invocation deadline passed",
    });
  };
  watchDeadline();

  try {
    return await (plugin.wrapInvocation?.(invocationInfo, executeInvocation) ??
      executeInvocation());
  } finally {
    // Every exit from the invocation funnels through here, including the normal-completion
    // path that never terminates. Without this, poll timers stay armed after the handler
    // returns and can fire during a later invocation in a reused execution environment.
    // Clear the deadline timer so it cannot terminate an invocation that already answered.
    clearTimeout(deadlineTimer);
    checkpointManager.dispose();
    // dispose closes admission without the termination callback. So abort the
    // signal here too: a step that the handler did not await can then stop.
    terminated.abort();
  }
}

/**
 * Validates that the event is a proper durable execution input
 */
function validateDurableExecutionEvent(event: unknown): void {
  const eventObj = event as Record<string, unknown>;
  if (!eventObj?.DurableExecutionArn || !eventObj?.CheckpointToken) {
    throw new Error(
      "Unexpected payload provided to start the durable execution.\n" +
        "Check your resource configurations to confirm the durability is set.",
    );
  }
}

/**
 * Writes an ERROR diagnostic for a plugin loading failure. The invocation returns FAILED
 * with the same error, so this only makes the failure visible in the function's logs. It uses
 * the default logger, built from the event and context the same way initializeExecutionContext
 * builds its init logger. Building or writing the diagnostic never changes the invocation result.
 */
function logPluginLoadFailure(
  error: unknown,
  event: DurableExecutionInvocationInput,
  context: Context,
): void {
  try {
    createDefaultLogger({
      durableExecutionArn: event.DurableExecutionArn,
      requestId: context.awsRequestId,
      tenantId: context.tenantId,
    }).error("Plugin loading failed; failing the invocation.", error);
  } catch {
    // A diagnostic failure must not replace the original durable failure.
  }
}

/**
 * Wraps a durable handler function to create a handler with automatic state persistence,
 * retry logic, and workflow orchestration capabilities.
 *
 * This function transforms your durable handler into a function that integrates
 * with the AWS Durable Execution service. The wrapped handler automatically manages execution state
 * and checkpointing.
 *
 * @typeParam TEvent - The type of the input event your handler expects (defaults to any)
 * @typeParam TResult - The type of the result your handler returns (defaults to any)
 * @typeParam TLogger - The type of custom logger implementation (defaults to DurableLogger)
 *
 * @param handler - Your durable handler function that uses the DurableContext for operations
 * @param config - Optional configuration for custom advanced settings
 *
 * @returns A handler function that automatically manages durability
 *
 * @example
 * **Basic Usage:**
 * ```typescript
 * import { withDurableExecution, DurableExecutionHandler } from '@aws/durable-execution-sdk-js';
 *
 * const durableHandler: DurableExecutionHandler<MyEvent, MyResult> = async (event, context) => {
 *   // Execute durable operations with automatic retry and checkpointing
 *   const userData = await context.step("fetch-user", async () =>
 *     fetchUserFromDB(event.userId)
 *   );
 *
 *   // Wait for external approval
 *   const approval = await context.waitForCallback("user-approval", async (callbackId) => {
 *     await sendApprovalEmail(callbackId, userData);
 *   });
 *
 *   // Process in parallel
 *   const results = await context.parallel("process-data", [
 *     async (ctx) => ctx.step("validate", () => validateData(userData)),
 *     async (ctx) => ctx.step("transform", () => transformData(userData))
 *   ]);
 *
 *   return { success: true, results };
 * };
 *
 * export const handler = withDurableExecution(durableHandler);
 * ```
 *
 * @example
 * **With Custom Configuration:**
 * ```typescript
 * import { LambdaClient } from '@aws-sdk/client-lambda';
 *
 * const customClient = new LambdaClient({
 *   region: 'us-west-2',
 *   maxAttempts: 5
 * });
 *
 * export const handler = withDurableExecution(durableHandler, {
 *   client: customClient
 * });
 * ```
 *
 * @example
 * **Passed Directly to the Handler:**
 * ```typescript
 * export const handler = withDurableExecution(async (event, context) => {
 *   const result = await context.step(async () => processEvent(event));
 *   return result;
 * });
 * ```
 *
 * @public
 */
export const withDurableExecution = <
  // biome-ignore lint/suspicious/noExplicitAny: deliberate -- public generic default, so `withDurableExecution(handler)` needs no type arguments; `unknown` would force every caller to annotate.
  TEvent = any,
  // biome-ignore lint/suspicious/noExplicitAny: deliberate -- public generic default, as with TEvent above.
  TResult = any,
  TLogger extends DurableLogger = DurableLogger,
>(
  handler: DurableExecutionHandler<TEvent, TResult, TLogger>,
  config?: DurableExecutionConfig,
): DurableLambdaHandler => {
  const pluginFactoriesPromise = loadConfiguredPlugins(config?.plugins);
  // Plugin loading starts during handler initialization. Attach a rejection handler
  // immediately so a cold-start configuration error cannot become an unhandled
  // rejection before Lambda invokes the exported handler; awaiting the original
  // promise below still reports the same error to the invocation.
  void pluginFactoriesPromise.catch(() => undefined);

  return async (
    event: DurableExecutionInvocationInput,
    context: Context,
  ): Promise<DurableExecutionInvocationOutput> => {
    validateDurableExecutionEvent(event);

    // Checked before the transport is constructed, because from here on a transport is
    // chosen and used: initializeExecutionContext reads execution state through it. The
    // remaining config checks stay where they are, after the plugin lifecycle has started,
    // since none of them affect which transport is built. No plugin hooks fire for this
    // error: nothing was transported and no operation exists to report on. FAILED rather
    // than a throw, so the platform does not retry a permanently-broken configuration.
    const transportConfigError = validateTransportConfig(config);
    if (transportConfigError) {
      return {
        Status: InvocationStatus.FAILED,
        Error: createErrorObjectFromError(new Error(transportConfigError)),
      };
    }

    let pluginFactories: readonly DurableInstrumentationPluginFactory[];
    try {
      // Awaited before execution state is read, so a misconfigured provider
      // fails the invocation here rather than mid-execution. No plugin instance
      // exists yet: instances are built per invocation inside runHandler, once
      // the invocation is described.
      pluginFactories = await pluginFactoriesPromise;
    } catch (error) {
      logPluginLoadFailure(error, event, context);
      return {
        Status: InvocationStatus.FAILED,
        Error: createErrorObjectFromError(error),
      };
    }

    try {
      const { executionContext, durableExecutionMode, checkpointToken } =
        await initializeExecutionContext(event, context, config);
      return await runHandler(
        event,
        context,
        executionContext,
        durableExecutionMode,
        checkpointToken,
        handler,
        pluginFactories,
        config,
      );
    } catch (error) {
      // A transport that states the failure is fatal for the execution is believed,
      // wherever that error surfaces. In practice it comes from reading execution state
      // during initialization, which is the one client call with no checkpoint classifier
      // to consult; checkpoint failures are classified in CheckpointManager and reach this
      // point already wrapped. The try also covers the handler, so an EXECUTION-scoped
      // error thrown by handler code is honoured too -- see DurableExecutionClientError,
      // which documents that.
      if (
        isDurableExecutionClientError(error) &&
        error.scope === DurableExecutionClientErrorScope.EXECUTION
      ) {
        return {
          Status: InvocationStatus.FAILED,
          Error: createErrorObjectFromError(error),
        };
      }

      // Non-retryable customer errors (e.g., KMS key misconfiguration) should
      // fail the execution immediately rather than retrying the invocation.
      if (isNonRetryableCustomerError(error)) {
        return {
          Status: InvocationStatus.FAILED,
          Error: createErrorObjectFromError(error),
        };
      }
      throw error;
    }
  };
};
