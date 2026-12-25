import {
  type ExecutionContext,
  type WaitForConditionCheckFunc,
  type WaitForConditionConfig,
  type WaitForConditionDecision,
  OperationSubType,
  type WaitForConditionContext,
  DurablePromise,
  DurableExecutionMode,
  OperationLifecycleState,
} from "../../types";
import { durationToSeconds } from "../../utils/duration/duration";
import {
  OperationAction,
  OperationStatus,
  OperationType,
} from "../../types/wire";
import { log } from "../../utils/logger/logger";
import type { Checkpoint } from "../../utils/checkpoint/checkpoint-helper";
import { completeAfter } from "../../utils/checkpoint/complete-after";
import { defaultSerdes, type AnySerdes } from "../../utils/serdes/serdes";
import {
  safeSerialize,
  safeDeserialize,
} from "../../errors/serdes-errors/serdes-errors";
import { runWithContext } from "../../utils/context-tracker/context-tracker";
import { createErrorObjectFromError } from "../../utils/error-object/error-object";
import {
  DurableOperationError,
  WaitForConditionError,
} from "../../errors/durable-error/durable-error";
import type { DurableLogger } from "../../types/durable-logger";
import {
  type CustomerFnResult,
  type DurableInstrumentationPlugin,
  AttemptEndInfoOutcome,
  PluginOperationStatus,
} from "../../types/plugin";
import {
  toAttemptInfo,
  toAttemptEndInfo,
  backfillOperationInfo,
  toOperationInfo,
} from "../../utils/operation/operation";
import { hashId } from "../../utils/step-id-utils/step-id-utils";
import { validateReplayConsistency } from "../../utils/replay-validation/replay-validation";

export const createWaitForConditionHandler = <Logger extends DurableLogger>(
  context: ExecutionContext,
  checkpoint: Checkpoint,
  createStepId: () => string,
  logger: Logger,
  parentId: string | undefined,

  getDefaultSerdes?: () => AnySerdes,
  plugin: DurableInstrumentationPlugin = {},
  validateExplicitReplayConsistency: boolean = false,
) => {
  return <T>(
    nameOrCheck: string | undefined | WaitForConditionCheckFunc<T, Logger>,
    checkOrConfig?:
      | WaitForConditionCheckFunc<T, Logger>
      | WaitForConditionConfig<T>,
    maybeConfig?: WaitForConditionConfig<T>,
  ): DurablePromise<T> => {
    let name: string | undefined;
    let check: WaitForConditionCheckFunc<T, Logger>;
    let config: WaitForConditionConfig<T>;

    if (typeof nameOrCheck === "string" || nameOrCheck === undefined) {
      name = nameOrCheck;
      check = checkOrConfig as WaitForConditionCheckFunc<T, Logger>;
      config = maybeConfig as WaitForConditionConfig<T>;
    } else {
      check = nameOrCheck;
      config = checkOrConfig as WaitForConditionConfig<T>;
    }

    if (!config?.waitStrategy || config.initialState === undefined) {
      throw new TypeError(
        "waitForCondition requires config with waitStrategy and initialState",
      );
    }

    const stepId = createStepId();
    const serdes =
      config.serdes || (getDefaultSerdes ? getDefaultSerdes() : defaultSerdes);

    // An abandoned operation must stay parked, as a dropped checkpoint does,
    // so the caller's catch does not run. Check before the retry wait, when
    // the checkpoint manager may already have deleted the operation, and
    // after it, when an ancestor finished while the timer ran.
    const waitForRetryOrPark = async (): Promise<void> => {
      if (checkpoint.hasFinishedAncestor?.(stepId)) {
        return new Promise<void>(() => {});
      }
      await checkpoint.waitForRetryTimer(stepId);
      if (checkpoint.hasFinishedAncestor?.(stepId)) {
        return new Promise<void>(() => {});
      }
    };

    const phase1Promise = (async (): Promise<T> => {
      let stepData = context.getStepData(stepId);

      // Native waitForCondition does not validate replay consistency yet.
      // An explicit-ID call must still detect a changed name, type, or subtype,
      // so run the same check as the other explicit-ID operations.
      if (validateExplicitReplayConsistency) {
        validateReplayConsistency(
          stepId,
          {
            type: OperationType.STEP,
            name,
            subType: OperationSubType.WAIT_FOR_CONDITION,
          },
          stepData,
          context,
        );
      }

      const opInfo = {
        id: hashId(stepId),
        name: name,
        type: OperationType.STEP,
        subType: OperationSubType.WAIT_FOR_CONDITION,
        parentId: parentId ? hashId(parentId) : undefined,
      };

      // Check if already completed
      if (stepData?.Status === OperationStatus.SUCCEEDED) {
        log("⏭️", "WaitForCondition already completed:", { stepId });

        const result = stepData.StepDetails?.Result;
        return await completeAfter(
          checkpoint,
          stepId,
          () =>
            safeDeserialize(
              serdes,
              result,
              stepId,
              name,
              context.terminationManager,
              context.durableExecutionArn,
            ),
          {
            stepId,
            name,
            type: OperationType.STEP,
            subType: OperationSubType.WAIT_FOR_CONDITION,
            parentId,
          },
        );
      }

      // Check if already failed
      if (stepData?.Status === OperationStatus.FAILED) {
        checkpoint.markOperationState(
          stepId,
          OperationLifecycleState.COMPLETED,
          {
            metadata: {
              stepId,
              name,
              type: OperationType.STEP,
              subType: OperationSubType.WAIT_FOR_CONDITION,
              parentId,
            },
          },
        );

        if (stepData.StepDetails?.Error) {
          throw DurableOperationError.fromErrorObject(
            stepData.StepDetails.Error,
          );
        }
        throw new WaitForConditionError("waitForCondition failed");
      }

      // Check if pending retry
      if (stepData?.Status === OperationStatus.PENDING) {
        checkpoint.markOperationState(
          stepId,
          OperationLifecycleState.RETRY_WAITING,
          {
            metadata: {
              stepId,
              name,
              type: OperationType.STEP,
              subType: OperationSubType.WAIT_FOR_CONDITION,
              parentId,
            },
            endTimestamp: stepData.StepDetails?.NextAttemptTimestamp,
          },
        );
        return (async (): Promise<T> => {
          await waitForRetryOrPark();
          stepData = context.getStepData(stepId);
          return await executeCheckLogic();
        })();
      }

      return await executeCheckLogic();

      async function executeCheckLogic(): Promise<T> {
        stepData = context.getStepData(stepId);

        // Mark the operation EXECUTING before deserializing the current state.
        // Otherwise the invocation could suspend while an async deserializer
        // runs, before the check starts.
        checkpoint.markOperationState(
          stepId,
          OperationLifecycleState.EXECUTING,
          {
            metadata: {
              stepId,
              name,
              type: OperationType.STEP,
              subType: OperationSubType.WAIT_FOR_CONDITION,
              parentId,
            },
          },
        );

        // Get current state. A previous attempt saved its state when the
        // attempt count is 1 or more and Result is present. START may clear
        // Result, so a missing Result cannot be told apart from an undefined
        // saved state. Fall back to initialState in that case; an empty
        // string is still a saved state.
        const hasSavedState =
          (stepData?.Status === OperationStatus.STARTED ||
            stepData?.Status === OperationStatus.READY) &&
          (stepData.StepDetails?.Attempt ?? 0) >= 1 &&
          stepData.StepDetails?.Result !== undefined;

        let currentState: T;
        if (hasSavedState) {
          currentState = await safeDeserialize(
            serdes,
            stepData?.StepDetails?.Result,
            stepId,
            name,
            context.terminationManager,
            context.durableExecutionArn,
          );
        } else {
          // Round-trip initialState through the serdes so the first check sees
          // the same shape as a check that resumes from a checkpoint.
          const serializedInitialState = await safeSerialize(
            serdes,
            config.initialState,
            stepId,
            name,
            context.terminationManager,
            context.durableExecutionArn,
          );
          currentState = await safeDeserialize(
            serdes,
            serializedInitialState,
            stepId,
            name,
            context.terminationManager,
            context.durableExecutionArn,
          );
        }

        const currentAttempt = (stepData?.StepDetails?.Attempt ?? 0) + 1;

        // The checkpoint manager drops the checkpoints of an operation whose
        // ancestor context finished, so no end hook can follow a start hook.
        // Choose after the awaited state deserialization, right before the
        // START checkpoint: an ancestor can finish during the deserialization,
        // and then this attempt must not send a start hook either.
        const hooks: DurableInstrumentationPlugin =
          checkpoint.hasFinishedAncestor?.(stepId) ? {} : plugin;

        // Checkpoint START if not already started
        if (stepData?.Status !== OperationStatus.STARTED) {
          const isRetryAttempt = (stepData?.StepDetails?.Attempt || 0) >= 1;
          // Not awaited on purpose. checkpoint() does not reject: a failed batch terminates the invocation.
          void checkpoint.checkpoint(stepId, {
            Id: stepId,
            ParentId: parentId,
            Action: OperationAction.START,
            SubType: OperationSubType.WAIT_FOR_CONDITION,
            Type: OperationType.STEP,
            Name: name,
          });
          const operationInfo = toOperationInfo(stepData);
          backfillOperationInfo(operationInfo, opInfo);
          await hooks.onOperationStart?.({
            ...opInfo,
            status: PluginOperationStatus.STARTED,
            isReplay: isRetryAttempt,
          });
        } else {
          const operationInfo = toOperationInfo(stepData);
          backfillOperationInfo(operationInfo, opInfo);
          await hooks.onOperationStart?.({ ...operationInfo, isReplay: true });
        }

        const attemptStartTimestamp = new Date();
        try {
          const waitForConditionContext: WaitForConditionContext<Logger> = {
            logger,
            attempt: currentAttempt,
          };

          const attemptInfo = toAttemptInfo(stepData, currentAttempt);
          backfillOperationInfo(attemptInfo, opInfo);
          attemptInfo.startTimestamp = attemptStartTimestamp;
          const checkFunc = (): Promise<T> =>
            check(currentState, waitForConditionContext);

          await hooks.onOperationAttemptStart?.(attemptInfo);

          const wrapOperationAttemptFn = hooks.wrapOperationAttemptFn;
          const newState: T = (await runWithContext(
            stepId,
            parentId,
            wrapOperationAttemptFn
              ? (): CustomerFnResult =>
                  wrapOperationAttemptFn.call(hooks, attemptInfo, checkFunc)
              : checkFunc,
            currentAttempt,
            DurableExecutionMode.ExecutionMode,
            name,
          )) as T;

          const serializedState = await safeSerialize(
            serdes,
            newState,
            stepId,
            name,
            context.terminationManager,
            context.durableExecutionArn,
          );
          const deserializedState = await safeDeserialize(
            serdes,
            serializedState,
            stepId,
            name,
            context.terminationManager,
            context.durableExecutionArn,
          );

          const decision: WaitForConditionDecision = config.waitStrategy(
            deserializedState,
            currentAttempt,
          );

          if (!decision.shouldContinue) {
            await checkpoint.checkpoint(stepId, {
              Id: stepId,
              ParentId: parentId,
              Action: OperationAction.SUCCEED,
              SubType: OperationSubType.WAIT_FOR_CONDITION,
              Type: OperationType.STEP,
              Payload: serializedState,
              Name: name,
            });
            stepData = context.getStepData(stepId);
            const attemptEndInfo = toAttemptEndInfo(
              stepData,
              AttemptEndInfoOutcome.SUCCEEDED,
              {
                attempt: currentAttempt,
              },
            );
            backfillOperationInfo(attemptEndInfo, opInfo);
            await hooks.onOperationAttemptEnd?.({
              ...attemptEndInfo,
              startTimestamp: attemptStartTimestamp,
              endTimestamp: attemptEndInfo.endTimestamp ?? new Date(),
            });
            await hooks.onOperationEnd?.({
              ...attemptEndInfo,
              isReplay: false,
            });
            // waitStrategy is user code and may have mutated deserializedState.
            // Return the value that was checkpointed, as a replay would. The
            // operation stays EXECUTING until that value is deserialized.
            return await completeAfter(checkpoint, stepId, () =>
              safeDeserialize(
                serdes,
                serializedState,
                stepId,
                name,
                context.terminationManager,
                context.durableExecutionArn,
              ),
            );
          }

          const nextAttemptDelaySeconds = durationToSeconds(decision.delay);
          await checkpoint.checkpoint(stepId, {
            Id: stepId,
            ParentId: parentId,
            Action: OperationAction.RETRY,
            SubType: OperationSubType.WAIT_FOR_CONDITION,
            Type: OperationType.STEP,
            Payload: serializedState,
            Name: name,
            StepOptions: {
              NextAttemptDelaySeconds: nextAttemptDelaySeconds,
            },
          });
          stepData = context.getStepData(stepId);
          const attemptEndInfo = toAttemptEndInfo(
            stepData,
            AttemptEndInfoOutcome.SUCCEEDED,
            {
              attempt: currentAttempt,
            },
          );
          backfillOperationInfo(attemptEndInfo, opInfo);
          await hooks.onOperationAttemptEnd?.({
            ...attemptEndInfo,
            startTimestamp: attemptStartTimestamp,
            endTimestamp: attemptEndInfo.endTimestamp ?? new Date(),
          });

          checkpoint.markOperationState(
            stepId,
            OperationLifecycleState.RETRY_WAITING,
            {
              metadata: {
                stepId,
                name,
                type: OperationType.STEP,
                subType: OperationSubType.WAIT_FOR_CONDITION,
                parentId,
              },
              endTimestamp:
                context.getStepData(stepId)?.StepDetails?.NextAttemptTimestamp,
            },
          );
        } catch (error) {
          await checkpoint.checkpoint(stepId, {
            Id: stepId,
            ParentId: parentId,
            Action: OperationAction.FAIL,
            SubType: OperationSubType.WAIT_FOR_CONDITION,
            Type: OperationType.STEP,
            Error: createErrorObjectFromError(error),
            Name: name,
          });
          checkpoint.markOperationState(
            stepId,
            OperationLifecycleState.COMPLETED,
          );
          stepData = context.getStepData(stepId);
          const attemptEndInfo = toAttemptEndInfo(
            stepData,
            AttemptEndInfoOutcome.FAILED,
            {
              attempt: currentAttempt,
              error: error instanceof Error ? error : new Error(String(error)),
            },
          );
          backfillOperationInfo(attemptEndInfo, opInfo);
          await hooks.onOperationAttemptEnd?.({
            ...attemptEndInfo,
            startTimestamp: attemptStartTimestamp,
            endTimestamp: attemptEndInfo.endTimestamp ?? new Date(),
          });
          await hooks.onOperationEnd?.({
            ...attemptEndInfo,
            isReplay: false,
            error: error instanceof Error ? error : new Error(String(error)),
          });
          throw DurableOperationError.fromErrorObject(
            createErrorObjectFromError(error),
          );
        }

        // Only the continue-polling path reaches here: the other try paths
        // return and the catch throws. The next attempt runs outside the try,
        // so a failure in it is not caught by this attempt's catch, which
        // would send a second FAIL for the same operation.
        await waitForRetryOrPark();
        return await executeCheckLogic();
      }
    })();

    phase1Promise.catch(() => {});

    return new DurablePromise(async () => {
      checkpoint.markOperationAwaited(stepId);
      return await phase1Promise;
    });
  };
};
