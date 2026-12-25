import {
  type ExecutionContext,
  type CreateCallbackConfig,
  type CreateCallbackResult,
  OperationSubType,
  DurablePromise,
  OperationLifecycleState,
} from "../../types";
import { OperationStatus, OperationType } from "../../types/wire";
import { log } from "../../utils/logger/logger";
import type { Checkpoint } from "../../utils/checkpoint/checkpoint-helper";
import { completeAfter } from "../../utils/checkpoint/complete-after";
import type { Serdes, AnySerdesDeserializer } from "../../utils/serdes/serdes";
import { safeDeserialize } from "../../errors/serdes-errors/serdes-errors";
import {
  CallbackError,
  CallbackExternalError,
  CallbackTimeoutError,
} from "../../errors/durable-error/durable-error";
import { validateReplayConsistency } from "../../utils/replay-validation/replay-validation";
import { durationToSeconds } from "../../utils/duration/duration";
import { createCallbackPromise } from "./callback-promise";
import type { DurableInstrumentationPlugin } from "../../types/plugin";
import {
  backfillOperationInfo,
  toOperationInfo,
} from "../../utils/operation/operation";
import { hashId } from "../../utils/step-id-utils/step-id-utils";
import { leaveReplayModeOfActiveContext } from "../../utils/context-tracker/context-tracker";

export const createPassThroughSerdes = <T>(): Serdes<T> => ({
  serialize: async (value: T | undefined) => value as string | undefined,
  deserialize: async (data: string | undefined) => data as T | undefined,
});

export const createCallback = (
  context: ExecutionContext,
  checkpoint: Checkpoint,
  createStepId: () => string,
  checkAndUpdateReplayMode: () => void,
  parentId?: string,

  getDefaultCallbackDeserializer?: () => AnySerdesDeserializer,
  plugin: DurableInstrumentationPlugin = {},
  // Plugin-only operation name; never checkpointed. Labels the CALLBACK span.
  pluginOperationName?: string,
) => {
  return <T>(
    nameOrConfig?: string | undefined | CreateCallbackConfig<T>,
    maybeConfig?: CreateCallbackConfig<T>,
  ): DurablePromise<CreateCallbackResult<T>> => {
    let name: string | undefined;
    let config: CreateCallbackConfig<T> | undefined;

    if (typeof nameOrConfig === "string" || nameOrConfig === undefined) {
      name = nameOrConfig;
      config = maybeConfig;
    } else {
      config = nameOrConfig;
    }

    const stepId = createStepId();
    // A custom subtype labels callbacks of a custom operation. It is typed as
    // OperationSubType, like ChildConfig.subType in the child context handler.
    const subType =
      (config?.subType as OperationSubType) || OperationSubType.CALLBACK;
    const serdes =
      config?.serdes ||
      (getDefaultCallbackDeserializer
        ? getDefaultCallbackDeserializer()
        : createPassThroughSerdes<T>());

    const opInfo = {
      id: hashId(stepId),
      name: pluginOperationName ?? name,
      type: OperationType.CALLBACK,
      subType,
      parentId: parentId ? hashId(parentId) : undefined,
    };

    // Phase 1: Setup and checkpoint
    let isCompleted = false;
    // Whether the callback finished between the previous invocation and this one.
    let isNewResult = false;

    const phase1Promise = (async (): Promise<void> => {
      log("📞", "Callback phase 1:", { stepId, name });

      let stepData = context.getStepData(stepId);

      // Validate replay consistency
      validateReplayConsistency(
        stepId,
        {
          type: OperationType.CALLBACK,
          name,
          subType,
        },
        stepData,
        context,
      );

      // Check if already completed
      if (stepData?.Status === OperationStatus.SUCCEEDED) {
        log("⏭️", "Callback already completed:", { stepId });
        checkAndUpdateReplayMode();

        checkpoint.markOperationState(
          stepId,
          OperationLifecycleState.COMPLETED,
          {
            metadata: {
              stepId,
              name,
              type: OperationType.CALLBACK,
              subType,
              parentId,
            },
          },
        );

        const operationInfo = toOperationInfo(stepData);
        backfillOperationInfo(operationInfo, opInfo);
        const isUpdatedBetweenInvocation =
          context.isOperationUpdatedBetweenInvocation(opInfo.id);
        isNewResult = isUpdatedBetweenInvocation;
        await plugin.onOperationEnd?.({
          ...operationInfo,
          isReplay: !isUpdatedBetweenInvocation,
        });

        isCompleted = true;
        return;
      }

      // Check if already failed
      if (
        stepData?.Status === OperationStatus.FAILED ||
        stepData?.Status === OperationStatus.TIMED_OUT ||
        stepData?.Status === OperationStatus.STOPPED ||
        stepData?.Status === OperationStatus.CANCELLED
      ) {
        log("❌", "Callback already failed:", { stepId });
        checkAndUpdateReplayMode();

        checkpoint.markOperationState(
          stepId,
          OperationLifecycleState.COMPLETED,
          {
            metadata: {
              stepId,
              name,
              type: OperationType.CALLBACK,
              subType,
              parentId,
            },
          },
        );

        const operationInfo = toOperationInfo(stepData);
        backfillOperationInfo(operationInfo, opInfo);
        const isUpdatedBetweenInvocation =
          context.isOperationUpdatedBetweenInvocation(opInfo.id);
        isNewResult = isUpdatedBetweenInvocation;
        await plugin.onOperationEnd?.({
          ...operationInfo,
          isReplay: !isUpdatedBetweenInvocation,
        });

        isCompleted = true;
        return;
      }

      // Start callback if not already started
      if (!stepData) {
        await checkpoint.checkpoint(stepId, {
          Id: stepId,
          ParentId: parentId,
          Action: "START",
          SubType: subType,
          Type: OperationType.CALLBACK,
          Name: name,
          CallbackOptions: {
            TimeoutSeconds: config?.timeout
              ? durationToSeconds(config.timeout)
              : undefined,
            HeartbeatTimeoutSeconds: config?.heartbeatTimeout
              ? durationToSeconds(config.heartbeatTimeout)
              : undefined,
          },
        });

        // Refresh stepData after checkpoint
        stepData = context.getStepData(stepId);
        const operationInfo = toOperationInfo(stepData);
        backfillOperationInfo(operationInfo, opInfo);
        await plugin.onOperationStart?.({ ...operationInfo, isReplay: false });
      } else {
        const operationInfo = toOperationInfo(stepData);
        backfillOperationInfo(operationInfo, opInfo);
        await plugin.onOperationStart?.({ ...operationInfo, isReplay: true });
      }

      // Mark as IDLE_NOT_AWAITED
      checkpoint.markOperationState(
        stepId,
        OperationLifecycleState.IDLE_NOT_AWAITED,
        {
          metadata: {
            stepId,
            name,
            type: OperationType.CALLBACK,
            subType,
            parentId,
          },
        },
      );

      log("✅", "Callback phase 1 complete:", { stepId });
    })();

    phase1Promise.catch(() => {});

    // Phase 2: Handle results and create callback promise
    return new DurablePromise(async (): Promise<CreateCallbackResult<T>> => {
      await phase1Promise;

      if (isCompleted) {
        const stepData = context.getStepData(stepId);

        const callbackData = stepData?.CallbackDetails;
        if (!callbackData?.CallbackId) {
          throw new CallbackError(
            `No callback ID found for callback: ${stepId}`,
          );
        }

        if (stepData?.Status === OperationStatus.SUCCEEDED) {
          // Phase 1 marked the callback COMPLETED. Count it as active again
          // while the replayed result is deserialized.
          const deserializedResult = await completeAfter(
            checkpoint,
            stepId,
            () =>
              safeDeserialize(
                serdes,
                callbackData.Result,
                stepId,
                name,
                context.terminationManager,
                context.durableExecutionArn,
              ),
          );

          // The callback's result is new to the context that awaits it when
          // the callback finished while the execution was suspended.
          const resolvedPromise = new DurablePromise(async (): Promise<T> => {
            if (isNewResult) {
              leaveReplayModeOfActiveContext();
            }
            return deserializedResult as T;
          });

          return [resolvedPromise, callbackData.CallbackId];
        }

        // Handle failure or timeout
        const error = stepData?.CallbackDetails?.Error;
        const isTimeout = stepData?.Status === OperationStatus.TIMED_OUT;

        const callbackError = error
          ? ((): CallbackError => {
              const cause = new Error(error.ErrorMessage);
              cause.name = error.ErrorType || "Error";
              // Error.stack is typed without undefined. A missing trace clears the stack.
              Object.assign(cause, { stack: error.StackTrace?.join("\n") });

              if (isTimeout) {
                return new CallbackTimeoutError(
                  error.ErrorMessage || "Callback timed out",
                  cause,
                  error.ErrorData,
                );
              }

              return new CallbackExternalError(
                error.ErrorMessage || "Callback failed",
                cause,
                error.ErrorData,
              );
            })()
          : isTimeout
            ? new CallbackTimeoutError("Callback timed out")
            : new CallbackExternalError("Callback failed");

        const rejectedPromise = new DurablePromise(async (): Promise<T> => {
          if (isNewResult) {
            leaveReplayModeOfActiveContext();
          }
          throw callbackError;
        });
        return [rejectedPromise, callbackData.CallbackId];
      }

      log("📞", "Callback phase 2:", { stepId });

      const stepData = context.getStepData(stepId);
      const callbackData = stepData?.CallbackDetails;
      if (!callbackData?.CallbackId) {
        throw new CallbackError(
          `No callback ID found for started callback: ${stepId}`,
        );
      }

      const callbackId = callbackData.CallbackId;

      const callbackPromise = createCallbackPromise<T>(
        context,
        checkpoint,
        stepId,
        name,
        serdes,
        checkAndUpdateReplayMode,
        plugin,
        opInfo,
      );

      log("✅", "Callback created:", { stepId, name, callbackId });

      return [callbackPromise, callbackId];
    });
  };
};
