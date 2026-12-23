import {
  type ExecutionContext,
  type InvokeConfig,
  OperationSubType,
  DurablePromise,
  OperationLifecycleState,
} from "../../types";
import { InvokeError } from "../../errors/durable-error/durable-error";
import {
  type ErrorObject,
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
import { validateReplayConsistency } from "../../utils/replay-validation/replay-validation";
import type { DurableInstrumentationPlugin } from "../../types/plugin";
import {
  backfillOperationInfo,
  toOperationInfo,
} from "../../utils/operation/operation";
import { hashId } from "../../utils/step-id-utils/step-id-utils";

/**
 * Builds the {@link InvokeError} thrown for a failed chained invoke.
 *
 * The cause carries the invoked function's error type as its `name` (and its
 * stack trace), the same way the callback handlers and
 * `DurableOperationError.fromErrorObject` build theirs, so `error.cause.name`
 * is the remote error's type (for example `"PaymentError"`) rather than a
 * generic `"Error"`. A cause is created only when the remote error reported a
 * message or a type.
 */
function toInvokeError(error: ErrorObject | undefined): InvokeError {
  if (!error) return new InvokeError("Invoke failed");
  let cause: Error | undefined;
  if (error.ErrorMessage || error.ErrorType) {
    cause = new Error(error.ErrorMessage);
    cause.name = error.ErrorType || "Error";
    // Error.stack is typed without undefined. A missing trace clears the stack.
    Object.assign(cause, { stack: error.StackTrace?.join("\n") });
  }
  return new InvokeError(
    error.ErrorMessage || "Invoke failed",
    cause,
    error.ErrorData,
  );
}

export const createInvokeHandler = (
  context: ExecutionContext,
  checkpoint: Checkpoint,
  createStepId: () => string,
  parentId?: string,
  checkAndUpdateReplayMode?: (forceExecution?: boolean) => void,

  getDefaultSerdes?: () => AnySerdes,
  plugin: DurableInstrumentationPlugin = {},
): {
  <I, O>(
    funcId: string,
    input?: I,
    config?: InvokeConfig<I, O>,
  ): DurablePromise<O>;
  <I, O>(
    name: string,
    funcId: string,
    input?: I,
    config?: InvokeConfig<I, O>,
  ): DurablePromise<O>;
} => {
  function invokeHandler<I, O>(
    funcId: string,
    input?: I,
    config?: InvokeConfig<I, O>,
  ): DurablePromise<O>;
  function invokeHandler<I, O>(
    name: string,
    funcId: string,
    input?: I,
    config?: InvokeConfig<I, O>,
  ): DurablePromise<O>;
  function invokeHandler<I, O>(
    nameOrFuncId: string,
    funcIdOrInput?: string | I,
    inputOrConfig?: I | InvokeConfig<I, O>,
    maybeConfig?: InvokeConfig<I, O>,
  ): DurablePromise<O> {
    const isNameFirst = typeof funcIdOrInput === "string";
    const name = isNameFirst ? nameOrFuncId : undefined;
    const funcId = isNameFirst ? (funcIdOrInput as string) : nameOrFuncId;
    const input = isNameFirst
      ? (inputOrConfig as I | undefined)
      : (funcIdOrInput as I | undefined);
    const config = isNameFirst
      ? maybeConfig
      : (inputOrConfig as InvokeConfig<I, O>);

    const stepId = createStepId();

    const opInfo = {
      id: hashId(stepId),
      name: name,
      type: OperationType.CHAINED_INVOKE,
      subType: OperationSubType.CHAINED_INVOKE,
      parentId: parentId ? hashId(parentId) : undefined,
    };

    // Replay can end at the await of an invoke that ended between invocations.
    // Without a trustworthy UpdatedOperationIds signal for this invoke, the
    // previous invocation may have stopped at an earlier unfinished operation.
    // End replay here unconditionally, as before the next-operation check
    // existed.
    const checkReplayAtAwait = (): void => {
      const isUpdated = context.isOperationUpdatedBetweenInvocation(opInfo.id);
      checkAndUpdateReplayMode?.(!isUpdated);
    };
    const checkReplayAtCreation = (): void => {
      if (!context.isOperationUpdatedBetweenInvocation(opInfo.id)) {
        checkAndUpdateReplayMode?.();
      }
    };

    // Phase 1: Start invoke operation
    let isCompleted = false;

    const phase1Promise = (async (): Promise<void> => {
      log("🔗", "Invoke phase 1:", { stepId, name: name || funcId });

      let stepData = context.getStepData(stepId);

      // Validate replay consistency
      validateReplayConsistency(
        stepId,
        {
          type: OperationType.CHAINED_INVOKE,
          name,
          subType: OperationSubType.CHAINED_INVOKE,
        },
        stepData,
        context,
      );

      // Check if already completed
      if (stepData?.Status === OperationStatus.SUCCEEDED) {
        log("⏭️", "Invoke already completed:", { stepId });
        checkReplayAtCreation();

        checkpoint.markOperationState(
          stepId,
          OperationLifecycleState.COMPLETED,
          {
            metadata: {
              stepId,
              name,
              type: OperationType.CHAINED_INVOKE,
              subType: OperationSubType.CHAINED_INVOKE,
              parentId,
            },
          },
        );

        const operationInfo = toOperationInfo(stepData);
        backfillOperationInfo(operationInfo, opInfo);
        const isUpdatedBetweenInvocation =
          context.isOperationUpdatedBetweenInvocation(opInfo.id);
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
        log("❌", "Invoke already failed:", { stepId });
        checkReplayAtCreation();

        checkpoint.markOperationState(
          stepId,
          OperationLifecycleState.COMPLETED,
          {
            metadata: {
              stepId,
              name,
              type: OperationType.CHAINED_INVOKE,
              subType: OperationSubType.CHAINED_INVOKE,
              parentId,
            },
          },
        );

        const operationInfo = toOperationInfo(stepData);
        backfillOperationInfo(operationInfo, opInfo);
        const isUpdatedBetweenInvocation =
          context.isOperationUpdatedBetweenInvocation(opInfo.id);
        await plugin.onOperationEnd?.({
          ...operationInfo,
          isReplay: !isUpdatedBetweenInvocation,
        });

        isCompleted = true;
        return;
      }

      // Start invoke if not already started
      if (!stepData) {
        const serializedPayload = await safeSerialize(
          config?.payloadSerdes ||
            (getDefaultSerdes ? getDefaultSerdes() : defaultSerdes),
          input,
          stepId,
          name,
          context.terminationManager,
          context.durableExecutionArn,
        );

        // Collect only for a new START. A persisted START keeps its original
        // propagation context on replay; an uncommitted attempt may recompute.
        const metadata = plugin.providePropagationMetadata?.({
          executionArn: context.durableExecutionArn,
          operationId: opInfo.id,
          parentOperationId: opInfo.parentId,
          targetFunctionName: funcId,
        });

        await checkpoint.checkpoint(stepId, {
          Id: stepId,
          ParentId: parentId,
          Action: OperationAction.START,
          SubType: OperationSubType.CHAINED_INVOKE,
          Type: OperationType.CHAINED_INVOKE,
          Name: name,
          Payload: serializedPayload,
          ChainedInvokeOptions: {
            FunctionName: funcId,
            ...(config?.tenantId && { TenantId: config.tenantId }),
            ...(metadata?.xAmznTraceId !== undefined && {
              XAmznTraceId: metadata.xAmznTraceId,
            }),
          },
        });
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
            type: OperationType.CHAINED_INVOKE,
            subType: OperationSubType.CHAINED_INVOKE,
            parentId,
          },
        },
      );

      log("✅", "Invoke phase 1 complete:", { stepId });
    })();

    phase1Promise.catch(() => {});

    // Phase 2: Wait for completion
    return new DurablePromise(async () => {
      await phase1Promise;

      if (isCompleted) {
        // Replay can end at the await of an invoke that ended between
        // invocations: the previous invocation stopped there. It cannot end at
        // creation, because the code before the await already ran. When the
        // update signal does not list this invoke, the previous invocation may
        // have stopped at an earlier unfinished operation, and replay ends here.
        checkReplayAtAwait();
        const stepData = context.getStepData(stepId);

        if (stepData?.Status === OperationStatus.SUCCEEDED) {
          const invokeDetails = stepData.ChainedInvokeDetails;
          // Phase 1 marked the invoke COMPLETED. Count it as active again
          // while the replayed result is deserialized.
          return await completeAfter(checkpoint, stepId, () =>
            safeDeserialize(
              config?.resultSerdes ||
                (getDefaultSerdes ? getDefaultSerdes() : defaultSerdes),
              invokeDetails?.Result,
              stepId,
              name,
              context.terminationManager,
              context.durableExecutionArn,
            ),
          );
        }

        // Handle failure
        throw toInvokeError(stepData?.ChainedInvokeDetails?.Error);
      }

      log("🔗", "Invoke phase 2:", { stepId });

      checkpoint.markOperationAwaited(stepId);

      await checkpoint.waitForStatusChange(stepId);

      const stepData = context.getStepData(stepId);

      if (stepData?.Status === OperationStatus.SUCCEEDED) {
        log("✅", "Invoke completed:", { stepId });
        checkAndUpdateReplayMode?.();

        // The invoke stays EXECUTING until its result is deserialized.
        return await completeAfter(checkpoint, stepId, async () => {
          const operationInfo = toOperationInfo(stepData);
          backfillOperationInfo(operationInfo, opInfo);
          await plugin.onOperationEnd?.({ ...operationInfo, isReplay: false });

          const invokeDetails = stepData.ChainedInvokeDetails;
          return await safeDeserialize(
            config?.resultSerdes ||
              (getDefaultSerdes ? getDefaultSerdes() : defaultSerdes),
            invokeDetails?.Result,
            stepId,
            name,
            context.terminationManager,
            context.durableExecutionArn,
          );
        });
      }

      // Handle failure
      log("❌", "Invoke failed:", { stepId, status: stepData?.Status });

      checkpoint.markOperationState(stepId, OperationLifecycleState.COMPLETED);

      const invokeError = stepData?.ChainedInvokeDetails?.Error;
      const operationInfo = toOperationInfo(stepData);
      backfillOperationInfo(operationInfo, opInfo);
      await plugin.onOperationEnd?.({
        ...operationInfo,
        isReplay: false,
      });

      checkAndUpdateReplayMode?.();
      throw toInvokeError(invokeError);
    });
  }

  return invokeHandler;
};
