import { createContextStorage } from "./context-storage";
import { TerminationManager } from "../../termination-manager/termination-manager";
import { TerminationReason } from "../../termination-manager/types";
import { DurableExecutionMode } from "../../types";

/**
 * The execution that an active context belongs to.
 *
 * Loggers read these values for each log entry. A logger instance can be shared by several
 * executions in one process, including executions of different handlers. So the values must
 * come from the active context, not from the `DurableContext` that configured the logger.
 */
export interface ActiveExecutionIdentity {
  executionArn: string;
  requestId: string;
  tenantId?: string | undefined;
  /**
   * Returns the log fields that this execution's plugins add. Absent when the handler has no
   * plugin that adds log fields.
   */
  enrichLogContext?:
    | (() => Record<string, string | number | boolean> | undefined)
    | undefined;
}

interface ContextInfo {
  contextId: string;
  parentId?: string | undefined;
  attempt?: number | undefined;
  durableExecutionMode?: DurableExecutionMode | undefined;
  operationName?: string | undefined;
  execution?: ActiveExecutionIdentity | undefined;
  /** Live mode lookup for a child context whose mode can change on replay. */
  getDurableExecutionMode?: (() => DurableExecutionMode) | undefined;
}

const asyncLocalStorage = createContextStorage<ContextInfo>();

export const getActiveContext = (): ContextInfo | undefined => {
  return asyncLocalStorage.getStore();
};

/**
 * Runs `fn` with the given operation as the active context.
 *
 * The new context keeps the execution identity of the context that is active when this is
 * called. Only the root context sets the identity, through {@link runWithRootContext}.
 *
 * On a runtime without `AsyncLocalStorage` the storage is a synchronous fallback, which is only
 * safe because every call site passes an async callback whose promise the caller awaits: the
 * context is forgotten at the callback's first suspension rather than leaking into an unrelated
 * frame. Re-entering this across a suspension would silently break that — see
 * `SynchronousContextStorage` in ./context-storage.
 */
export const runWithContext = <T>(
  contextId: string,
  parentId: string | undefined,
  fn: () => T,
  attempt?: number,
  durableExecutionMode?: DurableExecutionMode,
  operationName?: string,
  getDurableExecutionMode?: () => DurableExecutionMode,
): T => {
  return asyncLocalStorage.run(
    {
      contextId,
      parentId,
      attempt,
      durableExecutionMode,
      operationName,
      execution: asyncLocalStorage.getStore()?.execution,
      getDurableExecutionMode,
    },
    fn,
  );
};

/**
 * Runs the customer handler with the root context active, and records which execution it
 * belongs to. Every context that the handler starts keeps this identity.
 */
export const runWithRootContext = <T>(
  execution: ActiveExecutionIdentity,
  fn: () => T,
): T => {
  return asyncLocalStorage.run({ contextId: "root", execution }, fn);
};

export const validateContextUsage = (
  operationContextId: string | undefined,
  operationName: string,
  terminationManager: TerminationManager,
): void => {
  const contextId = operationContextId || "root";
  const activeContext = getActiveContext();

  if (!activeContext) {
    return;
  }

  if (activeContext.contextId !== contextId) {
    const errorMessage = `Context usage error in "${operationName}": You are using a parent or sibling context instead of the current child context. Expected context ID: "${activeContext.contextId}", but got: "${operationContextId}". When inside runInChildContext(), you must use the child context parameter, not the parent context.`;
    terminationManager.terminate({
      reason: TerminationReason.CONTEXT_VALIDATION_ERROR,
      message: errorMessage,
      error: new Error(errorMessage),
    });

    // Only call termination manager, don't throw or return promise
  }
};
