import {
  type ExecutionContext,
  DurablePromise,
  OperationLifecycleState,
} from "../../types";
import { OperationStatus } from "../../types/wire";
import { safeDeserialize } from "../../errors/serdes-errors/serdes-errors";
import {
  CallbackError,
  CallbackExternalError,
  CallbackTimeoutError,
} from "../../errors/durable-error/durable-error";
import type { Serdes } from "../../utils/serdes/serdes";
import { log } from "../../utils/logger/logger";
import type { Checkpoint } from "../../utils/checkpoint/checkpoint-helper";
import { completeAfter } from "../../utils/checkpoint/complete-after";
import { leaveReplayModeOfActiveContext } from "../../utils/context-tracker/context-tracker";
import type {
  DurableInstrumentationPlugin,
  OperationInfo,
} from "../../types/plugin";
import {
  backfillOperationInfo,
  toOperationInfo,
} from "../../utils/operation/operation";

export const createCallbackPromise = <T>(
  context: ExecutionContext,
  checkpoint: Checkpoint,
  stepId: string,
  stepName: string | undefined,
  serdes: Omit<Serdes<T>, "serialize">,
  checkAndUpdateReplayMode: () => void,
  plugin: DurableInstrumentationPlugin = {},
  opInfo: Partial<OperationInfo> = {},
): DurablePromise<T> => {
  return new DurablePromise(async (): Promise<T> => {
    log("🔄", "Callback promise phase 2:", { stepId, stepName });

    checkpoint.markOperationAwaited(stepId);

    await checkpoint.waitForStatusChange(stepId);
    // The callback finished during this invocation, so its result is new to
    // the context that awaits it, which can differ from the one that created
    // the callback.
    leaveReplayModeOfActiveContext();

    const stepData = context.getStepData(stepId);

    if (stepData?.Status === OperationStatus.SUCCEEDED) {
      log("✅", "Callback completed:", { stepId });
      checkAndUpdateReplayMode();

      // The callback stays EXECUTING until its result is deserialized.
      return await completeAfter(checkpoint, stepId, async () => {
        const operationInfo = toOperationInfo(stepData);
        backfillOperationInfo(operationInfo, opInfo);
        await plugin.onOperationEnd?.({ ...operationInfo, isReplay: false });

        const callbackData = stepData.CallbackDetails;
        if (!callbackData) {
          throw new CallbackError(
            `No callback data found for completed callback: ${stepId}`,
          );
        }

        const result = await safeDeserialize(
          serdes,
          callbackData.Result,
          stepId,
          stepName,
          context.terminationManager,
          context.durableExecutionArn,
        );

        return result as T;
      });
    }

    // Handle failure
    log("❌", "Callback failed:", { stepId, status: stepData?.Status });

    checkpoint.markOperationState(stepId, OperationLifecycleState.COMPLETED);

    const callbackData = stepData?.CallbackDetails;
    const error = callbackData?.Error;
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

    const operationInfo = toOperationInfo(stepData);
    backfillOperationInfo(operationInfo, opInfo);
    await plugin.onOperationEnd?.({
      ...operationInfo,
      isReplay: false,
      // Keep synthesized caller failures out of backend error metadata when
      // the callback completed without error details.
      error: operationInfo.error ? callbackError : undefined,
    });

    throw callbackError;
  });
};
