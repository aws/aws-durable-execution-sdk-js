import {
  type ExecutionContext,
  type DurableContext,
  type StepFunc,
  type StepConfig,
  type ChildFunc,
  type ChildConfig,
  type CreateCallbackConfig,
  type CreateCallbackResult,
  type WaitForCallbackSubmitterFunc,
  type WaitForCallbackConfig,
  type WaitForConditionCheckFunc,
  type WaitForConditionConfig,
  type MapFunc,
  type MapConfig,
  type Duration,
  type ParallelFunc,
  type ParallelConfig,
  type NamedParallelBranch,
  type ConcurrentExecutionItem,
  type ConcurrentExecutor,
  type ConcurrencyConfig,
  type LoggerConfig,
  type InvokeConfig,
  DurableExecutionMode,
  type BatchResult,
  DurablePromise,
  type DurableLogData,
} from "../../types";
import type { InternalDurableContext } from "../../types/internal-context";
import type { Context } from "aws-lambda";
import { CheckpointManager } from "../../utils/checkpoint/checkpoint-manager";
import { TERMINAL_STATUSES } from "../../utils/operation/terminal-statuses";
import { EventEmitter } from "events";
import { createStepHandler } from "../../handlers/step-handler/step-handler";
import { createInvokeHandler } from "../../handlers/invoke-handler/invoke-handler";
import { createRunInChildContextHandler } from "../../handlers/run-in-child-context-handler/run-in-child-context-handler";
import { resolveChildArgs } from "../../handlers/run-in-child-context-handler/resolve-child-args";
import { createWaitHandler } from "../../handlers/wait-handler/wait-handler";
import { createWaitForConditionHandler } from "../../handlers/wait-for-condition-handler/wait-for-condition-handler";
import {
  createCallback as createCallbackFactory,
  createPassThroughSerdes,
} from "../../handlers/callback-handler/callback";
import { createWaitForCallbackHandler } from "../../handlers/wait-for-callback-handler/wait-for-callback-handler";
import { createMapHandler } from "../../handlers/map-handler/map-handler";
import { createParallelHandler } from "../../handlers/parallel-handler/parallel-handler";
import { createPromiseHandler } from "../../handlers/promise-handler/promise-handler";
import { createConcurrentExecutionHandler } from "../../handlers/concurrent-execution-handler/concurrent-execution-handler";
import { OperationStatus, OperationType } from "../../types/wire";
import type { Operation } from "../../types/wire";
import { ModeManagement } from "./mode-management/mode-management";
import {
  getActiveContext,
  validateContextUsage,
} from "../../utils/context-tracker/context-tracker";
import type {
  DurableContextLogger,
  DurableLogger,
  DurableLoggingContext,
} from "../../types/durable-logger";
import { hashId } from "../../utils/step-id-utils/step-id-utils";
import {
  type SerdesConfig,
  defaultSerdes,
  type AnySerdes,
  type AnySerdesDeserializer,
} from "../../utils/serdes/serdes";
import type { DurableInstrumentationPlugin } from "../../types/plugin";
import type { RetryDecision, StepSemantics } from "../../types/step";
import { terminateForUnrecoverableError } from "../../utils/termination-helper/termination-helper";

export interface DurableExecution {
  checkpointManager: CheckpointManager;
  stepDataEmitter: EventEmitter;
  plugin: DurableInstrumentationPlugin;
  setTerminating(): void;
  /** From `DurableExecutionConfig.defaultStepSemantics`. */
  defaultStepSemantics?: StepSemantics | undefined;
  /** From `DurableExecutionConfig.defaultRetryStrategy`. */
  defaultRetryStrategy?:
    | ((error: Error, attemptCount: number) => RetryDecision)
    | undefined;
}

/**
 * Whether a record has a final outcome that replay returns as is.
 *
 * Only wait, callback and invoke records can be TIMED_OUT, STOPPED or
 * CANCELLED. For a step, child context or waitForCondition, main's rule stays:
 * only SUCCEEDED and FAILED count as finished. Any other status ends replay at
 * creation, which can repeat a line but never drops one.
 */
const isTerminal = (stepData: Operation | undefined): boolean => {
  if (stepData?.Status === undefined) return false;
  if (
    stepData.Status === OperationStatus.SUCCEEDED ||
    stepData.Status === OperationStatus.FAILED
  ) {
    return true;
  }
  return (
    (stepData.Type === OperationType.WAIT ||
      stepData.Type === OperationType.CALLBACK ||
      stepData.Type === OperationType.CHAINED_INVOKE) &&
    TERMINAL_STATUSES.includes(stepData.Status)
  );
};

/**
 * Whether an operation counts as finished for the replay-mode decision.
 *
 * A wait, callback or invoke can also finish between invocations as TIMED_OUT,
 * STOPPED or CANCELLED. Without the update signal, main's rule is safer: treat
 * those records as unfinished so replay ends at creation. A repeated line is
 * acceptable; a lost line is not.
 */
const isFinishedForReplay = (
  stepData: Operation,
  isUpdatedBetweenInvocations: boolean,
): boolean =>
  stepData.Status === OperationStatus.SUCCEEDED ||
  stepData.Status === OperationStatus.FAILED ||
  (isUpdatedBetweenInvocations && isTerminal(stepData));

export const DURABLE_CONTEXT_BRAND = Symbol.for(
  "@aws/durable-execution-sdk-js/durable-context",
);

export class DurableContextImpl<Logger extends DurableLogger>
  implements DurableContext<Logger>, InternalDurableContext<Logger>
{
  readonly [DURABLE_CONTEXT_BRAND] = true;

  private _stepPrefix?: string | undefined;
  private _stepCounter: number = 0;
  private durableLogger: Logger;
  private modeAwareLoggingEnabled: boolean = true;
  private checkpoint: CheckpointManager;
  private durableExecutionMode: DurableExecutionMode;
  private _parentId?: string | undefined;
  private modeManagement: ModeManagement;
  private durableExecution: DurableExecution;

  /**
   * Remaining depth budget for preserving child-context operations across
   * suspend/resume. A context sets `ReplayChildren` on a child it runs when the
   * child's budget (this value minus 1) is >= 1. Decremented by one for each
   * nested context. `0` (default) disables preservation; `Infinity` preserves
   * the whole tree. Seeded at the root from
   * `DurableExecutionConfig.pluginsConfig.childOperationsDepth`.
   * @internal
   */
  private _preserveChildDepth: number = 0;

  private _defaultSerdes: AnySerdes = defaultSerdes;

  /**
   * Aborted when the invocation terminates or when a non-virtual context that
   * contains this one finishes. Steps of this context receive it as
   * `StepContext.signal`.
   */
  private readonly _signal: AbortSignal;

  private _defaultCallbackDeserializer: AnySerdesDeserializer =
    createPassThroughSerdes();
  private _customCallbackDeserializerSet: boolean = false;

  public logger: DurableContextLogger<Logger>;
  public readonly executionContext: {
    readonly durableExecutionArn: string;
  };

  get [Symbol.toStringTag](): string {
    return "DurableContext";
  }

  constructor(
    private _executionContext: ExecutionContext,
    public lambdaContext: Context,
    durableExecutionMode: DurableExecutionMode,
    inheritedLogger: Logger,
    stepPrefix: string | undefined,
    durableExecution: DurableExecution,
    parentId?: string,
    preserveChildDepth: number = 0,
    signal: AbortSignal = new AbortController().signal,
  ) {
    this._signal = signal;
    this._stepPrefix = stepPrefix;
    this._parentId = parentId;
    this._preserveChildDepth = preserveChildDepth;
    this.durableExecution = durableExecution;
    this.durableLogger = inheritedLogger;
    this.durableLogger.configureDurableLoggingContext?.(
      this.getDurableLoggingContext(),
    );
    this.logger = this.createModeAwareLogger(inheritedLogger);

    this.executionContext = {
      durableExecutionArn: _executionContext.durableExecutionArn,
    };

    this.durableExecutionMode = durableExecutionMode;

    this.checkpoint = durableExecution.checkpointManager;

    this.modeManagement = new ModeManagement(
      this.captureExecutionState.bind(this),
      this.checkAndUpdateReplayMode.bind(this),
      this.checkForNonResolvingPromise.bind(this),
      (mode) => {
        this.durableExecutionMode = mode;
      },
    );
  }

  getDurableLoggingContext(): DurableLoggingContext {
    return {
      getDurableLogData: (): DurableLogData => {
        const activeContext = getActiveContext();

        // One logger instance can serve several executions in one process. It keeps only the
        // last logging context it was given, so this closure can belong to another execution.
        // The active context records the execution it runs in. So prefer its identity, and use
        // this context's identity only when no active context records one.
        const execution = activeContext?.execution ?? {
          executionArn: this._executionContext.durableExecutionArn,
          requestId: this._executionContext.requestId,
          tenantId: this._executionContext.tenantId,
        };

        const result: DurableLogData = {
          executionArn: execution.executionArn,
          requestId: execution.requestId,
          tenantId: execution.tenantId,
          operationId:
            !activeContext || activeContext?.contextId === "root"
              ? undefined
              : hashId(activeContext.contextId),
        };

        if (
          activeContext &&
          activeContext.contextId !== "root" &&
          activeContext.operationName !== undefined
        ) {
          result.operationName = activeContext.operationName;
        }

        if (activeContext?.attempt !== undefined) {
          result.attempt = activeContext.attempt;
        }

        return result;
      },
      getLogEnrichment: ():
        | Record<string, string | number | boolean>
        | undefined => {
        // As with the identity above, the logger may hold the logging context of another
        // handler, whose plugins differ. So prefer the plugins of the execution that the active
        // context records, and use this context's plugins only when none is recorded.
        const execution = getActiveContext()?.execution;
        try {
          return execution
            ? execution.enrichLogContext?.()
            : this.durableExecution.plugin?.enrichLogContext?.();
        } catch {
          // Plugin errors must never affect logging
          return undefined;
        }
      },
    };
  }

  private shouldLog(): boolean {
    const activeContext = getActiveContext();

    if (!this.modeAwareLoggingEnabled || !activeContext) {
      return true;
    }

    // This context's own mode changes when its replay ends. The mode that
    // the active context recorded when it started does not.
    if (activeContext.contextId === "root") {
      return this.durableExecutionMode === DurableExecutionMode.ExecutionMode;
    }

    return (
      activeContext.durableExecutionMode === DurableExecutionMode.ExecutionMode
    );
  }

  private createModeAwareLogger(logger: Logger): DurableContextLogger<Logger> {
    // The `return`s here are load-bearing and must stay. DurableContextLogger is
    // `Pick<Logger, "log" | "warn" | ...>`, so the CONCRETE type parameter's declared
    // return types survive -- it is only the DurableLogger constraint that declares
    // void. A caller whose logger returns something (a promise, a chainable) had that
    // value forwarded, so dropping the returns would be an observable public-API
    // change. An earlier revision of this migration did exactly that, on the mistaken
    // premise that "the underlying logger methods return void".
    //
    // Every mainstream logger (console, pino, Powertools) returns void, so the impact
    // is likely nil -- but a lint migration is the wrong place to find out.
    const durableContextLogger: DurableContextLogger<Logger> = {
      warn: (...args) => {
        if (this.shouldLog()) {
          return logger.warn(...args);
        }
      },
      debug: (...args) => {
        if (this.shouldLog()) {
          return logger.debug(...args);
        }
      },
      info: (...args) => {
        if (this.shouldLog()) {
          return logger.info(...args);
        }
      },
      error: (...args) => {
        if (this.shouldLog()) {
          return logger.error(...args);
        }
      },
    };

    if ("log" in logger) {
      durableContextLogger.log = (level, ...args): void => {
        if (this.shouldLog()) {
          // biome-ignore lint/correctness/noVoidTypeReturn: forwarding is deliberate, see the note above -- the `: void` annotation describes the DurableLogger contract, while the value returned is the concrete logger's. Removing the `return` would silently change public behaviour for a logger whose log() returns a value.
          return logger.log?.(level, ...args);
        }
      };
    }

    return durableContextLogger;
  }

  private createStepId(): string {
    this._stepCounter++;
    return this._stepPrefix
      ? `${this._stepPrefix}-${this._stepCounter}`
      : `${this._stepCounter}`;
  }

  /**
   * Returns the step ID that the next {@link createStepId} call will return,
   * WITHOUT advancing the counter. At operation boundaries (before the current
   * operation has claimed its ID) this is the ID of the current pending
   * operation — the one about to run.
   */
  private peekStepId(): string {
    const nextCounter = this._stepCounter + 1;
    return this._stepPrefix
      ? `${this._stepPrefix}-${nextCounter}`
      : `${nextCounter}`;
  }

  /**
   * ID source for an operation that runs under a caller-supplied ID.
   *
   * The caller supplies a complete logical ID (for example a task ID that
   * already contains its container ID), so the ID is returned as-is: prefixing
   * it would scope it twice, and the counter does not advance. The closure
   * captures the method argument, never instance state, so it stays correct
   * when a handler calls it after an `await`.
   */
  private stepIdSource(explicitId: string | undefined): () => string {
    return explicitId === undefined
      ? this.createStepId.bind(this)
      : () => explicitId;
  }

  /** Ends replay if this context is still replaying. */
  private endReplay(): void {
    if (this.durableExecutionMode === DurableExecutionMode.ReplayMode) {
      this.durableExecutionMode = DurableExecutionMode.ExecutionMode;
    }
  }

  /**
   * Replay-mode callback for an operation handler.
   *
   * Handlers call this after their asynchronous checkpoint work. An
   * explicit-ID call passes its ID as an argument, so the callback does not
   * read shared state. A normal call reads the next counter ID.
   */
  private replayModeChecker(
    explicitId: string | undefined,
  ): (forceExecution?: boolean) => void {
    return (forceExecution = false): void => {
      // An operation that finished between invocations can be awaited after
      // lines that the earlier invocation never wrote. End replay at that
      // await. Repeating a line is safe; dropping one is not.
      if (forceExecution) {
        this.endReplay();
        return;
      }
      if (explicitId === undefined) {
        this.checkAndUpdateReplayMode();
      } else {
        this.checkAndUpdateReplayMode(explicitId);
      }
    };
  }

  /**
   * `waitForCallback` variant that runs under a caller-supplied ID.
   *
   * The supplied ID belongs to the native wait-for-callback child context. Its
   * callback operation and submitter step keep their native shape and counter
   * IDs, and the native handler supplies the SerDes, error mapping, replay
   * behavior and lifecycle events.
   *
   * @internal
   */
  _waitForCallbackWithExplicitId<T>(
    explicitId: string,
    nameOrSubmitter?: string | undefined | WaitForCallbackSubmitterFunc<Logger>,
    submitterOrConfig?:
      | WaitForCallbackSubmitterFunc<Logger>
      | WaitForCallbackConfig<T>,
    maybeConfig?: WaitForCallbackConfig<T>,
  ): DurablePromise<T> {
    return this.waitForCallbackInternal(
      explicitId,
      nameOrSubmitter,
      submitterOrConfig,
      maybeConfig,
    );
  }

  /**
   * Advances this context's step cursor by one without running an operation.
   *
   * Used by the concurrent-execution handler during summarized replay: when it
   * reconstructs a batch it reaches this method on the map/parallel child
   * context (via a narrow internal cast) to skip an item it does not
   * re-execute — one that was never started, or an in-flight item rebuilt as
   * STARTED. Advancing THIS context's cursor keeps the next terminal item's
   * runInChildContext aligned with its own step, so the non-resolving-promise
   * gate does not fire on the pending in-flight step (issue #751).
   * @internal
   */
  // biome-ignore lint/correctness/noUnusedPrivateClassMembers: ConcurrencyController calls it through a cast during replay.
  private skipNextOperation(): void {
    this._stepCounter++;
  }

  private checkAndUpdateReplayMode(
    explicitId?: string,
    allowChildProbe = false,
  ): void {
    if (this.durableExecutionMode === DurableExecutionMode.ReplayMode) {
      // An explicit-ID call must not consult the counter: the next counter ID
      // belongs to an unrelated operation, so it can switch replay mode on
      // the wrong checkpoint.
      const pendingStepId = explicitId ?? this.peekStepId();
      const pendingStepData = this._executionContext.getStepData(pendingStepId);
      // A virtual context (runInChildContext with virtualContext: true) is not
      // checkpointed itself, so getStepData(pendingStepId) returns undefined
      // even though replay should continue. Its first child operation IS
      // checkpointed under `${pendingStepId}-1`, so probe that before
      // concluding replay has finished. Without this check, replay mode is
      // prematurely switched to execution mode after a virtual context (issue
      // #578).
      //
      // The probe also applies to an explicit-ID virtual child context, which
      // has no checkpoint of its own either. Explicit operations that are
      // checkpointed themselves pass allowChildProbe = false: their own
      // checkpoint decides replay mode, and a child ID that happens to exist
      // must not keep replay mode on for a new operation.
      const hasCheckpointedChild =
        (explicitId === undefined || allowChildProbe) &&
        !pendingStepData &&
        this._executionContext.getStepData(`${pendingStepId}-1`) !== undefined;
      if (!pendingStepData && !hasCheckpointedChild) {
        this.durableExecutionMode = DurableExecutionMode.ExecutionMode;
      }
    }
  }

  private captureExecutionState(explicitId?: string): boolean {
    const wasInReplayMode =
      this.durableExecutionMode === DurableExecutionMode.ReplayMode;
    // See checkAndUpdateReplayMode: an explicit-ID call reads its own
    // checkpoint instead of peeking the counter.
    const pendingStepId = explicitId ?? this.peekStepId();
    const stepData = this._executionContext.getStepData(pendingStepId);
    const isUpdated =
      this._executionContext.isOperationUpdatedBetweenInvocation(
        hashId(pendingStepId),
      );
    const wasNotFinished =
      !!stepData && !isFinishedForReplay(stepData, isUpdated);
    return wasInReplayMode && wasNotFinished;
  }

  private checkForNonResolvingPromise(
    explicitId?: string,
  ): Promise<never> | null {
    // A terminated invocation records nothing further, so an operation it starts must not
    // run. On Lambda Managed Instances the handler's code keeps running after termination,
    // and a step started then would run its function with no record of it.
    if (this._executionContext.terminationManager.isTerminationRequested()) {
      return new Promise<never>(() => {});
    }
    if (
      this.durableExecutionMode === DurableExecutionMode.ReplaySucceededContext
    ) {
      // See checkAndUpdateReplayMode: do not use the counter for an
      // explicit-ID call.
      const pendingStepId = explicitId ?? this.peekStepId();
      const pendingStepData = this._executionContext.getStepData(pendingStepId);
      // A terminal record replays its outcome, so only an operation that was
      // still running is parked.
      if (pendingStepData && !isTerminal(pendingStepData)) {
        return new Promise<never>(() => {}); // Non-resolving promise
      }
    }
    return null;
  }

  private withModeManagement<T>(
    operation: () => Promise<T>,
    explicitId?: string,
    allowChildProbe = false,
  ): Promise<T> {
    return this.modeManagement.withModeManagement(
      operation,
      explicitId,
      allowChildProbe,
    );
  }

  private withDurableModeManagement<T>(
    operation: () => DurablePromise<T>,
    explicitId?: string,
    allowChildProbe = false,
  ): DurablePromise<T> {
    return this.modeManagement.withDurableModeManagement(
      operation,
      explicitId,
      allowChildProbe,
    );
  }

  step<T>(
    nameOrFn: string | undefined | StepFunc<T, Logger>,
    fnOrOptions?: StepFunc<T, Logger> | StepConfig<T>,
    maybeOptions?: StepConfig<T>,
  ): DurablePromise<T> {
    return this.stepInternal(
      undefined,
      undefined,
      nameOrFn,
      fnOrOptions,
      maybeOptions,
    );
  }

  /**
   * {@link step} variant that also labels the span with a plugin-only name.
   * Never checkpointed. See {@link InternalDurableContext}.
   * @internal
   */
  _stepWithPluginOperationName<T>(
    pluginOperationName: string | undefined,
    nameOrFn: string | undefined | StepFunc<T, Logger>,
    fnOrOptions?: StepFunc<T, Logger> | StepConfig<T>,
    maybeOptions?: StepConfig<T>,
  ): DurablePromise<T> {
    return this.stepInternal(
      undefined,
      pluginOperationName,
      nameOrFn,
      fnOrOptions,
      maybeOptions,
    );
  }

  /**
   * {@link step} variant that runs under a caller-supplied logical ID.
   *
   * The handler receives the ID as its ID source, so the counter does not
   * advance. Retry, serdes, errors, hooks and history shape are unchanged.
   * @internal
   */
  _stepWithExplicitId<T>(
    explicitId: string,
    nameOrFn: string | undefined | StepFunc<T, Logger>,
    fnOrOptions?: StepFunc<T, Logger> | StepConfig<T>,
    maybeOptions?: StepConfig<T>,
  ): DurablePromise<T> {
    return this.stepInternal(
      explicitId,
      undefined,
      nameOrFn,
      fnOrOptions,
      maybeOptions,
    );
  }

  private stepInternal<T>(
    explicitId: string | undefined,
    pluginOperationName: string | undefined,
    nameOrFn: string | undefined | StepFunc<T, Logger>,
    fnOrOptions?: StepFunc<T, Logger> | StepConfig<T>,
    maybeOptions?: StepConfig<T>,
  ): DurablePromise<T> {
    validateContextUsage(
      this._stepPrefix,
      "step",
      this._executionContext.terminationManager,
    );

    return this.withDurableModeManagement(() => {
      const stepHandler = createStepHandler(
        this._executionContext,
        this.checkpoint,
        this.lambdaContext,
        this.stepIdSource(explicitId),
        this.durableLogger,
        this._parentId,
        () => this._defaultSerdes,
        this.durableExecution.plugin,
        pluginOperationName,
        this._signal,
        this.durableExecution.defaultStepSemantics,
        this.durableExecution.defaultRetryStrategy,
      );

      return stepHandler(nameOrFn, fnOrOptions, maybeOptions);
    }, explicitId);
  }

  invoke<I, O>(
    nameOrFuncId: string,
    funcIdOrInput?: string | I,
    inputOrConfig?: I | InvokeConfig<I, O>,
    maybeConfig?: InvokeConfig<I, O>,
  ): DurablePromise<O> {
    return this.invokeInternal(
      undefined,
      nameOrFuncId,
      funcIdOrInput,
      inputOrConfig,
      maybeConfig,
    );
  }

  /**
   * {@link invoke} variant that runs under a caller-supplied logical ID.
   * @internal
   */
  _invokeWithExplicitId<I, O>(
    explicitId: string,
    nameOrFuncId: string,
    funcIdOrInput?: string | I,
    inputOrConfig?: I | InvokeConfig<I, O>,
    maybeConfig?: InvokeConfig<I, O>,
  ): DurablePromise<O> {
    return this.invokeInternal(
      explicitId,
      nameOrFuncId,
      funcIdOrInput,
      inputOrConfig,
      maybeConfig,
    );
  }

  private invokeInternal<I, O>(
    explicitId: string | undefined,
    nameOrFuncId: string,
    funcIdOrInput?: string | I,
    inputOrConfig?: I | InvokeConfig<I, O>,
    maybeConfig?: InvokeConfig<I, O>,
  ): DurablePromise<O> {
    validateContextUsage(
      this._stepPrefix,
      "invoke",
      this._executionContext.terminationManager,
    );
    return this.withDurableModeManagement(() => {
      const invokeHandler = createInvokeHandler(
        this._executionContext,
        this.checkpoint,
        this.stepIdSource(explicitId),
        this._parentId,
        this.replayModeChecker(explicitId),
        () => this._defaultSerdes,
        this.durableExecution.plugin,
      );
      return invokeHandler<I, O>(
        ...([
          nameOrFuncId,
          funcIdOrInput,
          inputOrConfig,
          maybeConfig,
        ] as Parameters<typeof invokeHandler<I, O>>),
      );
    }, explicitId);
  }

  runInChildContext<T>(
    nameOrFn: string | undefined | ChildFunc<T, Logger>,
    fnOrOptions?: ChildFunc<T, Logger> | ChildConfig<T>,
    maybeOptions?: ChildConfig<T>,
  ): DurablePromise<T> {
    return this.runInChildContextInternal(
      undefined,
      nameOrFn,
      fnOrOptions,
      maybeOptions,
    );
  }

  /**
   * {@link runInChildContext} variant that runs under a caller-supplied
   * logical ID. Only the child context takes the ID; operations in its body
   * keep their native counter IDs.
   * @internal
   */
  _runInChildContextWithExplicitId<T>(
    explicitId: string,
    nameOrFn: string | undefined | ChildFunc<T, Logger>,
    fnOrOptions?: ChildFunc<T, Logger> | ChildConfig<T>,
    maybeOptions?: ChildConfig<T>,
  ): DurablePromise<T> {
    return this.runInChildContextInternal(
      explicitId,
      nameOrFn,
      fnOrOptions,
      maybeOptions,
    );
  }

  /**
   * `runInChildContext` variant for internal wrapper contexts (promise
   * combinators) that have no children of their own. It keeps
   * `childOperationsDepth` from preserving the wrapper, which would re-run
   * its orchestration on replay instead of returning its stored result.
   * @internal
   */
  private runInChildContextSkippingChildOperationsDepth<T>(
    nameOrFn: string | undefined | ChildFunc<T, Logger>,
    fnOrOptions?: ChildFunc<T, Logger> | ChildConfig<T>,
    maybeOptions?: ChildConfig<T>,
  ): DurablePromise<T> {
    return this.runInChildContextInternal(
      undefined,
      nameOrFn,
      fnOrOptions,
      maybeOptions,
      true,
    );
  }

  private runInChildContextInternal<T>(
    explicitId: string | undefined,
    nameOrFn: string | undefined | ChildFunc<T, Logger>,
    fnOrOptions?: ChildFunc<T, Logger> | ChildConfig<T>,
    maybeOptions?: ChildConfig<T>,
    skipChildOperationsDepth: boolean = false,
  ): DurablePromise<T> {
    validateContextUsage(
      this._stepPrefix,
      "runInChildContext",
      this._executionContext.terminationManager,
    );
    const { options: childOptions } = resolveChildArgs<T, Logger>(
      nameOrFn,
      fnOrOptions,
      maybeOptions,
    );
    const isVirtualChild = childOptions?.virtualContext === true;
    const childPromise = this.runChildWithModeManagement<T>(
      explicitId,
      isVirtualChild,
      nameOrFn,
      fnOrOptions,
      maybeOptions,
      skipChildOperationsDepth,
    );
    if (!isVirtualChild) {
      return childPromise;
    }
    // A virtual child has no record, so its creation cannot end this
    // context's replay. When it settles, end replay here. The child ran in
    // execution mode, so a line after it can be new even when a concurrent
    // branch recorded the next operation. Repeating a line is safe; dropping
    // one is not.
    return new DurablePromise(async () => {
      try {
        return await childPromise;
      } finally {
        this.endReplay();
      }
    });
  }

  private runChildWithModeManagement<T>(
    explicitId: string | undefined,
    isVirtualChild: boolean,
    nameOrFn: string | undefined | ChildFunc<T, Logger>,
    fnOrOptions?: ChildFunc<T, Logger> | ChildConfig<T>,
    maybeOptions?: ChildConfig<T>,
    skipChildOperationsDepth: boolean = false,
  ): DurablePromise<T> {
    return this.withDurableModeManagement(
      () => {
        // Budget handed to the child context we're about to run: one level less
        // than ours (Infinity stays Infinity, and it never goes below 0). This
        // both (a) decides whether the child's own children are preserved
        // (ReplayChildren, in executeChildContext) and (b) seeds the child
        // context so its grandchildren decrement further.
        //
        // Virtual contexts (map/parallel FLAT nesting) are the exception: they
        // don't checkpoint and their children re-parent onto this context's
        // ancestor, so they add no node to the operation tree. Decrementing for
        // them would make `childOperationsDepth` count invisible layers and come
        // up short (off-by-one) for contexts nested inside a FLAT item. So pass
        // the budget through unchanged for a virtual child, keeping the depth
        // aligned with the visible operation tree.
        // A promise combinator passes skipChildOperationsDepth: its members
        // belong to the enclosing context, so the combinator has no children
        // of its own. Give it a zero budget so it neither sets ReplayChildren
        // nor passes a budget on.
        const childPreserveDepth = skipChildOperationsDepth
          ? 0
          : isVirtualChild
            ? this._preserveChildDepth
            : this._preserveChildDepth === Infinity
              ? Infinity
              : Math.max(0, this._preserveChildDepth - 1);
        const blockHandler = createRunInChildContextHandler(
          this._executionContext,
          this.checkpoint,
          this.lambdaContext,
          this.stepIdSource(explicitId),
          () => this.durableLogger,
          // Adapter function to maintain compatibility
          (
            executionContext,
            parentContext,
            durableExecutionMode,
            inheritedLogger,
            stepPrefix,
            _checkpointToken,
            parentId,
            ownSignal,
          ) => {
            const childCtx = createDurableContext(
              executionContext,
              parentContext,
              durableExecutionMode,
              inheritedLogger,
              stepPrefix,
              this.durableExecution,
              parentId,
              childPreserveDepth,
              ownSignal
                ? AbortSignal.any([this._signal, ownSignal])
                : this._signal,
            );
            // Propagate serdes config to child context
            childCtx.configureSerdes({
              defaultSerdes: this._defaultSerdes,
              ...(this._customCallbackDeserializerSet && {
                defaultCallbackDeserializer: this._defaultCallbackDeserializer,
              }),
            });
            return childCtx;
          },
          this._parentId,
          () => this._defaultSerdes,
          this.durableExecution.plugin,
          childPreserveDepth,
          skipChildOperationsDepth,
        );
        return blockHandler(nameOrFn, fnOrOptions, maybeOptions);
      },
      explicitId,
      isVirtualChild,
    );
  }

  wait(
    nameOrDuration: string | Duration,
    maybeDuration?: Duration,
  ): DurablePromise<void> {
    return this.waitInternal(undefined, nameOrDuration, maybeDuration);
  }

  /**
   * {@link wait} variant that runs under a caller-supplied logical ID.
   * @internal
   */
  _waitWithExplicitId(
    explicitId: string,
    nameOrDuration: string | Duration,
    maybeDuration?: Duration,
  ): DurablePromise<void> {
    return this.waitInternal(explicitId, nameOrDuration, maybeDuration);
  }

  private waitInternal(
    explicitId: string | undefined,
    nameOrDuration: string | Duration,
    maybeDuration?: Duration,
  ): DurablePromise<void> {
    validateContextUsage(
      this._stepPrefix,
      "wait",
      this._executionContext.terminationManager,
    );
    return this.withDurableModeManagement(() => {
      const waitHandler = createWaitHandler(
        this._executionContext,
        this.checkpoint,
        this.stepIdSource(explicitId),
        this._parentId,
        this.replayModeChecker(explicitId),
        this.durableExecution.plugin,
      );
      return typeof nameOrDuration === "string"
        ? // biome-ignore lint/style/noNonNullAssertion: the (name, duration) overload requires a duration.
          waitHandler(nameOrDuration, maybeDuration!)
        : waitHandler(nameOrDuration);
    }, explicitId);
  }

  /**
   * Configure logger behavior for this context
   *
   * This method allows partial configuration - only the properties provided will be updated.
   * For example, calling configureLogger(\{ modeAware: false \}) will only change the modeAware
   * setting without affecting any previously configured custom logger.
   *
   * @param config - Logger configuration options including customLogger and modeAware settings (default: modeAware=true)
   * @example
   * // Set custom logger and enable mode-aware logging
   * context.configureLogger(\{ customLogger: myLogger, modeAware: true \});
   *
   * // Later, disable mode-aware logging without changing the custom logger
   * context.configureLogger(\{ modeAware: false \});
   */
  configureLogger(config: LoggerConfig<Logger>): void {
    if (config.customLogger !== undefined) {
      this.durableLogger = config.customLogger;
      this.durableLogger.configureDurableLoggingContext?.(
        this.getDurableLoggingContext(),
      );
      this.logger = this.createModeAwareLogger(this.durableLogger);
    }
    if (config.modeAware !== undefined) {
      this.modeAwareLoggingEnabled = config.modeAware;
    }
  }

  configureSerdes(config: SerdesConfig): void {
    if (config.defaultSerdes !== undefined) {
      this._defaultSerdes = config.defaultSerdes;
    }
    if (config.defaultCallbackDeserializer !== undefined) {
      this._defaultCallbackDeserializer = config.defaultCallbackDeserializer;
      this._customCallbackDeserializerSet = true;
    }
  }

  createCallback<T>(
    nameOrConfig?: string | CreateCallbackConfig<T>,
    maybeConfig?: CreateCallbackConfig<T>,
  ): DurablePromise<CreateCallbackResult<T>> {
    return this.createCallbackInternal(
      undefined,
      undefined,
      nameOrConfig,
      maybeConfig,
    );
  }

  /**
   * {@link createCallback} variant that also labels the span with a
   * plugin-only name. Never checkpointed. See {@link InternalDurableContext}.
   * @internal
   */
  _createCallbackWithPluginOperationName<T>(
    pluginOperationName: string | undefined,
    nameOrConfig?: string | CreateCallbackConfig<T>,
    maybeConfig?: CreateCallbackConfig<T>,
  ): DurablePromise<CreateCallbackResult<T>> {
    return this.createCallbackInternal(
      undefined,
      pluginOperationName,
      nameOrConfig,
      maybeConfig,
    );
  }

  /**
   * {@link createCallback} variant that runs under a caller-supplied logical
   * ID.
   * @internal
   */
  _createCallbackWithExplicitId<T>(
    explicitId: string,
    nameOrConfig?: string | CreateCallbackConfig<T>,
    maybeConfig?: CreateCallbackConfig<T>,
  ): DurablePromise<CreateCallbackResult<T>> {
    return this.createCallbackInternal(
      explicitId,
      undefined,
      nameOrConfig,
      maybeConfig,
    );
  }

  private createCallbackInternal<T>(
    explicitId: string | undefined,
    pluginOperationName: string | undefined,
    nameOrConfig?: string | CreateCallbackConfig<T>,
    maybeConfig?: CreateCallbackConfig<T>,
  ): DurablePromise<CreateCallbackResult<T>> {
    validateContextUsage(
      this._stepPrefix,
      "createCallback",
      this._executionContext.terminationManager,
    );
    return this.withDurableModeManagement(() => {
      const callbackFactory = createCallbackFactory(
        this._executionContext,
        this.checkpoint,
        this.stepIdSource(explicitId),
        this.replayModeChecker(explicitId),
        this._parentId,
        () => this._defaultCallbackDeserializer,
        this.durableExecution.plugin,
        pluginOperationName,
      );
      return callbackFactory(nameOrConfig, maybeConfig);
    }, explicitId);
  }

  waitForCallback<T>(
    nameOrSubmitter?: string | undefined | WaitForCallbackSubmitterFunc<Logger>,
    submitterOrConfig?:
      | WaitForCallbackSubmitterFunc<Logger>
      | WaitForCallbackConfig<T>,
    maybeConfig?: WaitForCallbackConfig<T>,
  ): DurablePromise<T> {
    return this.waitForCallbackInternal(
      undefined,
      nameOrSubmitter,
      submitterOrConfig,
      maybeConfig,
    );
  }

  private waitForCallbackInternal<T>(
    explicitId: string | undefined,
    nameOrSubmitter?: string | undefined | WaitForCallbackSubmitterFunc<Logger>,
    submitterOrConfig?:
      | WaitForCallbackSubmitterFunc<Logger>
      | WaitForCallbackConfig<T>,
    maybeConfig?: WaitForCallbackConfig<T>,
  ): DurablePromise<T> {
    validateContextUsage(
      this._stepPrefix,
      "waitForCallback",
      this._executionContext.terminationManager,
    );
    return this.withDurableModeManagement(() => {
      // An explicit-ID call runs the native handler with the supplied ID on
      // its wait-for-callback child context. The child operations keep their
      // native counter IDs and all native SerDes, error and replay behavior.
      const runInChildContext: DurableContext<Logger>["runInChildContext"] =
        explicitId === undefined
          ? this.runInChildContext.bind(this)
          : <TChild>(
              nameOrFn: string | undefined | ChildFunc<TChild, Logger>,
              fnOrOptions?: ChildFunc<TChild, Logger> | ChildConfig<TChild>,
              childOptions?: ChildConfig<TChild>,
            ): DurablePromise<TChild> =>
              this._runInChildContextWithExplicitId(
                explicitId,
                nameOrFn,
                fnOrOptions,
                childOptions,
              );
      const waitForCallbackHandler = createWaitForCallbackHandler(
        this._executionContext,
        this.checkpoint,
        explicitId === undefined
          ? this.peekStepId.bind(this)
          : (): string => explicitId,
        runInChildContext,
        // Only pass the getter when the user has explicitly configured a custom
        // deserializer. The default is createPassThroughSerdes() which matches
        // the original behavior, so no injection is needed in that case.
        this._customCallbackDeserializerSet
          ? (): AnySerdesDeserializer => this._defaultCallbackDeserializer
          : undefined,
      );
      return waitForCallbackHandler(
        // biome-ignore lint/style/noNonNullAssertion: the overloads require a name or a submitter.
        nameOrSubmitter!,
        submitterOrConfig,
        maybeConfig,
      );
    }, explicitId);
  }

  waitForCondition<T>(
    nameOrCheckFunc: string | undefined | WaitForConditionCheckFunc<T, Logger>,
    checkFuncOrConfig?:
      | WaitForConditionCheckFunc<T, Logger>
      | WaitForConditionConfig<T>,
    maybeConfig?: WaitForConditionConfig<T>,
  ): DurablePromise<T> {
    return this.waitForConditionInternal(
      undefined,
      nameOrCheckFunc,
      checkFuncOrConfig,
      maybeConfig,
    );
  }

  /**
   * {@link waitForCondition} variant that runs under a caller-supplied logical
   * ID. It validates replay consistency, which native waitForCondition does
   * not do yet.
   * @internal
   */
  _waitForConditionWithExplicitId<T>(
    explicitId: string,
    nameOrCheckFunc: string | undefined | WaitForConditionCheckFunc<T, Logger>,
    checkFuncOrConfig?:
      | WaitForConditionCheckFunc<T, Logger>
      | WaitForConditionConfig<T>,
    maybeConfig?: WaitForConditionConfig<T>,
  ): DurablePromise<T> {
    return this.waitForConditionInternal(
      explicitId,
      nameOrCheckFunc,
      checkFuncOrConfig,
      maybeConfig,
    );
  }

  private waitForConditionInternal<T>(
    explicitId: string | undefined,
    nameOrCheckFunc: string | undefined | WaitForConditionCheckFunc<T, Logger>,
    checkFuncOrConfig?:
      | WaitForConditionCheckFunc<T, Logger>
      | WaitForConditionConfig<T>,
    maybeConfig?: WaitForConditionConfig<T>,
  ): DurablePromise<T> {
    validateContextUsage(
      this._stepPrefix,
      "waitForCondition",
      this._executionContext.terminationManager,
    );
    return this.withDurableModeManagement(() => {
      // The handler validates replay consistency for an explicit-ID call. A
      // native waitForCondition does not run this check yet, so leave native
      // behavior unchanged.
      const waitForConditionHandler = createWaitForConditionHandler(
        this._executionContext,
        this.checkpoint,
        this.stepIdSource(explicitId),
        this.durableLogger,
        this._parentId,
        () => this._defaultSerdes,
        this.durableExecution.plugin,
        explicitId !== undefined,
      );

      return typeof nameOrCheckFunc === "string" ||
        nameOrCheckFunc === undefined
        ? waitForConditionHandler(
            nameOrCheckFunc,
            checkFuncOrConfig as WaitForConditionCheckFunc<T, Logger>,
            // biome-ignore lint/style/noNonNullAssertion: the (name, check, config) overload requires a config.
            maybeConfig!,
          )
        : waitForConditionHandler(
            nameOrCheckFunc,
            checkFuncOrConfig as WaitForConditionConfig<T>,
          );
    }, explicitId);
  }

  map<TInput, TOutput>(
    nameOrItems: string | undefined | TInput[],
    itemsOrMapFunc: TInput[] | MapFunc<TInput, TOutput, Logger>,
    mapFuncOrConfig?:
      | MapFunc<TInput, TOutput, Logger>
      | MapConfig<TInput, TOutput>,
    maybeConfig?: MapConfig<TInput, TOutput>,
  ): DurablePromise<BatchResult<TOutput>> {
    return this.mapInternal(
      undefined,
      nameOrItems,
      itemsOrMapFunc,
      mapFuncOrConfig,
      maybeConfig,
    );
  }

  /**
   * {@link map} variant that runs its container under a caller-supplied
   * logical ID. Iterations keep their native counter IDs.
   * @internal
   */
  _mapWithExplicitId<TInput, TOutput>(
    explicitId: string,
    nameOrItems: string | undefined | TInput[],
    itemsOrMapFunc: TInput[] | MapFunc<TInput, TOutput, Logger>,
    mapFuncOrConfig?:
      | MapFunc<TInput, TOutput, Logger>
      | MapConfig<TInput, TOutput>,
    maybeConfig?: MapConfig<TInput, TOutput>,
  ): DurablePromise<BatchResult<TOutput>> {
    return this.mapInternal(
      explicitId,
      nameOrItems,
      itemsOrMapFunc,
      mapFuncOrConfig,
      maybeConfig,
    );
  }

  private mapInternal<TInput, TOutput>(
    explicitId: string | undefined,
    nameOrItems: string | undefined | TInput[],
    itemsOrMapFunc: TInput[] | MapFunc<TInput, TOutput, Logger>,
    mapFuncOrConfig?:
      | MapFunc<TInput, TOutput, Logger>
      | MapConfig<TInput, TOutput>,
    maybeConfig?: MapConfig<TInput, TOutput>,
  ): DurablePromise<BatchResult<TOutput>> {
    validateContextUsage(
      this._stepPrefix,
      "map",
      this._executionContext.terminationManager,
    );
    return this.withDurableModeManagement(() => {
      const mapHandler = createMapHandler(
        this._executionContext,
        this.concurrentExecutor(explicitId),
      );
      return mapHandler(
        nameOrItems,
        itemsOrMapFunc,
        mapFuncOrConfig,
        maybeConfig,
      );
    }, explicitId);
  }

  parallel<T>(
    nameOrBranches:
      | string
      | undefined
      | (ParallelFunc<T, Logger> | NamedParallelBranch<T, Logger>)[],
    branchesOrConfig?:
      | (ParallelFunc<T, Logger> | NamedParallelBranch<T, Logger>)[]
      | ParallelConfig<T>,
    maybeConfig?: ParallelConfig<T>,
  ): DurablePromise<BatchResult<T>> {
    return this.parallelInternal(
      undefined,
      nameOrBranches,
      branchesOrConfig,
      maybeConfig,
    );
  }

  /**
   * {@link parallel} variant that runs its container under a caller-supplied
   * logical ID. Branches keep their native counter IDs.
   * @internal
   */
  _parallelWithExplicitId<T>(
    explicitId: string,
    nameOrBranches:
      | string
      | undefined
      | (ParallelFunc<T, Logger> | NamedParallelBranch<T, Logger>)[],
    branchesOrConfig?:
      | (ParallelFunc<T, Logger> | NamedParallelBranch<T, Logger>)[]
      | ParallelConfig<T>,
    maybeConfig?: ParallelConfig<T>,
  ): DurablePromise<BatchResult<T>> {
    return this.parallelInternal(
      explicitId,
      nameOrBranches,
      branchesOrConfig,
      maybeConfig,
    );
  }

  private parallelInternal<T>(
    explicitId: string | undefined,
    nameOrBranches:
      | string
      | undefined
      | (ParallelFunc<T, Logger> | NamedParallelBranch<T, Logger>)[],
    branchesOrConfig?:
      | (ParallelFunc<T, Logger> | NamedParallelBranch<T, Logger>)[]
      | ParallelConfig<T>,
    maybeConfig?: ParallelConfig<T>,
  ): DurablePromise<BatchResult<T>> {
    validateContextUsage(
      this._stepPrefix,
      "parallel",
      this._executionContext.terminationManager,
    );
    return this.withDurableModeManagement(() => {
      const parallelHandler = createParallelHandler(
        this._executionContext,
        this.concurrentExecutor(explicitId),
      );
      return parallelHandler(nameOrBranches, branchesOrConfig, maybeConfig);
    }, explicitId);
  }

  /**
   * Builds the `executeConcurrently` function for map and parallel. The
   * explicit ID, when present, is captured by the returned closure as a plain
   * argument. It is not stored on the context.
   */
  private concurrentExecutor(explicitId: string | undefined) {
    return <TItem, TResult>(
      name: string | undefined,
      items: ConcurrentExecutionItem<TItem>[],
      executor: ConcurrentExecutor<TItem, TResult, Logger>,
      config?: ConcurrencyConfig<TResult>,
    ): DurablePromise<BatchResult<TResult>> =>
      this.executeConcurrentlyInternal(
        explicitId,
        name,
        items,
        executor,
        config,
      );
  }

  _executeConcurrently<TItem, TResult>(
    nameOrItems: string | undefined | ConcurrentExecutionItem<TItem>[],
    itemsOrExecutor?:
      | ConcurrentExecutionItem<TItem>[]
      | ConcurrentExecutor<TItem, TResult, Logger>,
    executorOrConfig?:
      | ConcurrentExecutor<TItem, TResult, Logger>
      | ConcurrencyConfig<TResult>,
    maybeConfig?: ConcurrencyConfig<TResult>,
  ): DurablePromise<BatchResult<TResult>> {
    return this.executeConcurrentlyInternal(
      undefined,
      nameOrItems,
      itemsOrExecutor,
      executorOrConfig,
      maybeConfig,
    );
  }

  private executeConcurrentlyInternal<TItem, TResult>(
    explicitId: string | undefined,
    nameOrItems: string | undefined | ConcurrentExecutionItem<TItem>[],
    itemsOrExecutor?:
      | ConcurrentExecutionItem<TItem>[]
      | ConcurrentExecutor<TItem, TResult, Logger>,
    executorOrConfig?:
      | ConcurrentExecutor<TItem, TResult, Logger>
      | ConcurrencyConfig<TResult>,
    maybeConfig?: ConcurrencyConfig<TResult>,
  ): DurablePromise<BatchResult<TResult>> {
    validateContextUsage(
      this._stepPrefix,
      "_executeConcurrently",
      this._executionContext.terminationManager,
    );
    return this.withDurableModeManagement(() => {
      const runInChildContext = <T>(
        nameOrFn: string | undefined | ChildFunc<T, Logger>,
        fnOrOptions?: ChildFunc<T, Logger> | ChildConfig<T>,
        maybeOptions?: ChildConfig<T>,
      ): DurablePromise<T> =>
        this.runInChildContextInternal(
          explicitId,
          nameOrFn,
          fnOrOptions,
          maybeOptions,
        );
      const concurrentExecutionHandler = createConcurrentExecutionHandler(
        this._executionContext,
        runInChildContext,
      );
      const promise = concurrentExecutionHandler(
        nameOrItems,
        itemsOrExecutor,
        executorOrConfig,
        maybeConfig,
      );
      // Prevent unhandled promise rejections
      promise?.catch(() => {});
      return promise;
    }, explicitId);
  }

  get promise(): DurableContext<Logger>["promise"] {
    return createPromiseHandler(
      this.runInChildContextSkippingChildOperationsDepth.bind(this),
      (error) =>
        terminateForUnrecoverableError(
          this._executionContext,
          error,
          "promise combinator",
        ),
      () => this._defaultSerdes,
    );
  }
}

export const createDurableContext = <Logger extends DurableLogger>(
  executionContext: ExecutionContext,
  parentContext: Context,
  durableExecutionMode: DurableExecutionMode,
  inheritedLogger: Logger,
  stepPrefix: string | undefined,
  durableExecution: DurableExecution,
  parentId?: string,
  preserveChildDepth: number = 0,
  signal?: AbortSignal,
): DurableContextImpl<Logger> => {
  return new DurableContextImpl<Logger>(
    executionContext,
    parentContext,
    durableExecutionMode,
    inheritedLogger,
    stepPrefix,
    durableExecution,
    parentId,
    preserveChildDepth,
    signal,
  );
};
