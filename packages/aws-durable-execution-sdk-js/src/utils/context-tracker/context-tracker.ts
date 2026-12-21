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

/**
 * The replay mode of a durable context (the root context or a child context).
 *
 * The mode of a durable context changes while its function runs: it moves from replay to
 * execution at its first operation that is new in this invocation. So the context tracker keeps
 * this live view, not a copy of the mode the context started with.
 */
export interface ContextModeState {
  /** Returns the context's mode now. */
  getDurableExecutionMode(): DurableExecutionMode;
  /** Moves the context from `ReplayMode` to `ExecutionMode`. Any other mode stays. */
  leaveReplayMode(): void;
}

interface ContextInfo {
  contextId: string;
  parentId?: string | undefined;
  attempt?: number | undefined;
  /**
   * The mode of a context whose mode does not change while it is active, such as a step or a
   * `waitForCondition` check. A durable context sets `modeState` instead.
   */
  durableExecutionMode?: DurableExecutionMode | undefined;
  /** The live mode of a durable context. */
  modeState?: ContextModeState | undefined;
  operationName?: string | undefined;
  execution?: ActiveExecutionIdentity | undefined;
}

const asyncLocalStorage = createContextStorage<ContextInfo>();

const contextModeStates = new WeakMap<object, ContextModeState>();

/** Records the mode state of a durable context, for {@link getContextModeState}. */
export const registerContextModeState = (
  context: object,
  modeState: ContextModeState,
): void => {
  contextModeStates.set(context, modeState);
};

/** Returns the mode state that a durable context registered, if any. */
export const getContextModeState = (
  context: object,
): ContextModeState | undefined => contextModeStates.get(context);

/**
 * Moves the active child context out of replay.
 *
 * An operation calls this when the caller awaits a result that is new in this invocation: the
 * operation finished during this invocation, or between the previous invocation and this one.
 * No earlier invocation ran the code after that `await`, so the child context that awaits must
 * not stay in replay. The context that awaits can differ from the context that started the
 * operation, for example when a child context awaits a callback its parent created. A
 * `DurablePromise` runs its executor when it is first awaited, so the active context there is
 * the one that awaits.
 *
 * The root context keeps its own rule: it leaves replay at its first operation that has no
 * record or has not finished.
 */
export const leaveReplayModeOfActiveContext = (): void => {
  const activeContext = getActiveContext();
  if (activeContext?.contextId !== "root") {
    activeContext?.modeState?.leaveReplayMode();
  }
};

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
  modeState?: ContextModeState,
): T => {
  return asyncLocalStorage.run(
    {
      contextId,
      parentId,
      attempt,
      durableExecutionMode,
      modeState,
      operationName,
      execution: asyncLocalStorage.getStore()?.execution,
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
  modeState?: ContextModeState,
): T => {
  return asyncLocalStorage.run({ contextId: "root", execution, modeState }, fn);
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
