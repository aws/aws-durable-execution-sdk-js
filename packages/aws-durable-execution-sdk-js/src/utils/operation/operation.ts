import type { Operation } from "../../types/wire";
import {
  type OperationInfo,
  PluginOperationStatus,
  type AttemptInfo,
  type AttemptEndInfo,
  AttemptEndInfoOutcome,
} from "../../types/plugin";
import { DurableOperationError } from "../../errors/durable-error/durable-error";
import { stripBatchFullResultPayload } from "../serdes/replay-payload-marker";

/**
 * Converts an Operation to an OperationInfo.
 *
 * @experimental This function is experimental and may be changed or removed in future releases.
 */
export function toOperationInfo(operation?: Operation): OperationInfo {
  const errorObject =
    operation?.StepDetails?.Error ??
    operation?.CallbackDetails?.Error ??
    operation?.ContextDetails?.Error ??
    operation?.ChainedInvokeDetails?.Error;
  const contextResult = operation?.ContextDetails?.Result;

  return {
    id: operation?.Id ?? "",
    name: operation?.Name,
    type: operation?.Type ?? "",
    subType: operation?.SubType,
    parentId: operation?.ParentId,
    status: operation?.Status as PluginOperationStatus | undefined,
    startTimestamp: operation?.StartTimestamp,
    endTimestamp: operation?.EndTimestamp,
    result:
      operation?.StepDetails?.Result ??
      operation?.CallbackDetails?.Result ??
      (contextResult === undefined
        ? undefined
        : stripBatchFullResultPayload(contextResult)) ??
      operation?.ChainedInvokeDetails?.Result,
    // An undefined field supplies no diagnostic detail, regardless of its name.
    // Defined values retain the existing converter behavior; this does not
    // add support for exposing arbitrary unknown fields on the resulting Error.
    error:
      errorObject &&
      Object.values(errorObject).some((value) => value !== undefined)
        ? DurableOperationError.fromErrorObject(errorObject, {
            // Only a context record can hold a BatchCompletionError that the
            // SDK rebuilds as its own class.
            preserveBatchCompletionError:
              errorObject === operation?.ContextDetails?.Error,
          })
        : undefined,
    attempt: operation?.StepDetails?.Attempt,
    isReplay: false,
  };
}

/**
 * Converts a Record of Operations to a Record of OperationInfo.
 *
 * @experimental This function is experimental and may be changed or removed in future releases.
 */
export function toOperationInfoMap(
  operations: Record<string, Operation>,
): Record<string, OperationInfo> {
  const result: Record<string, OperationInfo> = {};
  for (const [key, op] of Object.entries(operations)) {
    result[key] = toOperationInfo(op);
  }
  return result;
}

/**
 * Converts an Operation to an AttemptInfo.
 *
 * @experimental This function is experimental and may be changed or removed in future releases.
 */
export function toAttemptInfo(
  operation?: Operation,
  attempt?: number,
): AttemptInfo {
  return {
    ...toOperationInfo(operation),
    attempt: attempt ?? (operation?.StepDetails?.Attempt || 0),
  };
}

/**
 * Converts an Operation to an AttemptEndInfo with the given outcome.
 *
 * @experimental This function is experimental and may be changed or removed in future releases.
 */
export function toAttemptEndInfo(
  operation: Operation | undefined,
  outcome: AttemptEndInfoOutcome,
  options?: {
    attempt?: number;
    error?: Error;
  },
): AttemptEndInfo {
  return {
    ...toAttemptInfo(operation, options?.attempt),
    outcome,
    error: options?.error,
  };
}

/**
 * Backfills missing fields on an OperationInfo (or subtype) with the provided defaults.
 * Only sets a field if it's not already present (undefined or empty string).
 *
 * @experimental This function is experimental and may be changed or removed in future releases.
 */
export function backfillOperationInfo<T extends OperationInfo>(
  info: T,
  defaults: Partial<OperationInfo>,
): T {
  if (!info.id) info.id = defaults.id ?? "";
  if (!info.type) info.type = defaults.type ?? "";
  if (!info.subType) info.subType = defaults.subType;
  if (!info.name) info.name = defaults.name;
  if (!info.parentId) info.parentId = defaults.parentId;
  if (!info.startTimestamp) info.startTimestamp = defaults.startTimestamp;
  if (!info.endTimestamp) info.endTimestamp = defaults.endTimestamp;
  return info;
}
