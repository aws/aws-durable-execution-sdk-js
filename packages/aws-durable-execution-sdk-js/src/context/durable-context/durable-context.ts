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
  OperationSubType,
  type BatchResult,
  DurablePromise,
  type DurableLogData,
} from "../../types";
import type { InternalDurableContext } from "../../types/internal-context";
import type { Context } from "aws-lambda";
import { CheckpointManager } from "../../utils/checkpoint/checkpoint-manager";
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
import { completeAfter } from "../../utils/checkpoint/complete-after";
import { safeDeserialize } from "../../errors/serdes-errors/serdes-errors";
import {
  type SerdesConfig,
  defaultSerdes,
  type AnySerdes,
  type AnySerdesDeserializer,
} from "../../utils/serdes/serdes";
import type { DurableInstrumentationPlugin } from "../../types/plugin";
import type { RetryDecision, StepSemantics } from "../../types/step";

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
   * Set while {@link _runWithExplicitId} runs one operation. `pending` is true
   * until the operation claims its ID. The ID is caller-supplied and already
   * fully scoped, so it is used as-is: no step prefix and no counter advance.
   */
  private _explicitId: { id: string; pending: boolean } | undefined;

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
    const explicit = this._explicitId;
    if (explicit?.pending) {
      explicit.pending = false;
      // The caller supplies a complete logical ID (for example a task ID that
      // already contains its container ID). Prefixing it with this context's
      // step prefix would scope it twice.
      return explicit.id;
    }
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
   *
   * An explicit ID is returned while it is pending, without consuming it, so
   * callers that need the operation's ID before its handler claims it see the
   * same ID.
   */
  private peekStepId(): string {
    const explicit = this._explicitId;
    if (explicit?.pending) {
      return explicit.id;
    }
    const nextCounter = this._stepCounter + 1;
    return this._stepPrefix
      ? `${this._stepPrefix}-${nextCounter}`
      : `${nextCounter}`;
  }

  /**
   * The explicit ID in scope for the operation that is about to start, if any.
   */
  private currentExplicitId(): string | undefined {
    return this._explicitId?.pending ? this._explicitId.id : undefined;
  }

  /**
   * Replay-mode callback for an operation handler. For an explicit-ID call the
   * callback must read the explicit ID, not the counter, because it runs after
   * the handler's asynchronous checkpoints.
   */
  private replayModeChecker(): () => void {
    const explicitId = this.currentExplicitId();
    return explicitId !== undefined
      ? (): void => this.checkAndUpdateReplayMode(explicitId)
      : this.checkAndUpdateReplayMode.bind(this);
  }

  /**
   * Runs one existing operation under a caller-supplied logical ID.
   *
   * The operation uses its native handler, so retry, serdes, errors, plugin
   * hooks and history shape are unchanged. The ID is returned by the next
   * {@link createStepId} call without advancing the counter, so later normal
   * operations keep the IDs they would have had without this call.
   *
   * Only one operation may be started per call. Child operations started by
   * that operation use their own context and their normal counter IDs.
   *
   * @internal
   */
  _runWithExplicitId<T>(
    explicitId: string,
    operation: () => DurablePromise<T>,
  ): DurablePromise<T> {
    const previous = this._explicitId;
    this._explicitId = { id: explicitId, pending: true };
    try {
      // The operation's own withDurableModeManagement call performs the replay
      // checks. It must be the call that decides replay mode, because only the
      // operation knows whether it is checkpointed itself or is a virtual
      // context whose first child holds the checkpoint.
      return operation();
    } finally {
      this._explicitId = previous;
    }
  }

  /**
   * `waitForCallback` variant that runs under a caller-supplied ID.
   *
   * The supplied ID belongs to an outer callback container. The native
   * wait-for-callback context, its callback operation and its submitter step
   * keep their native shape and counter IDs inside that container.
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
    const name =
      typeof nameOrSubmitter === "string" ? nameOrSubmitter : undefined;

    let config: WaitForCallbackConfig<T> | undefined;
    if (typeof nameOrSubmitter === "function") {
      config = submitterOrConfig as WaitForCallbackConfig<T> | undefined;
    } else {
      config =
        typeof submitterOrConfig === "function" ? maybeConfig : undefined;
    }

    // The inner waitForCallback must return the raw callback result string.
    // The outer container has no serializer for a value that the callback
    // serdes already deserialized, so it must round-trip the raw string and
    // apply the callback serdes once, after the container.
    const passThrough = createPassThroughSerdes<string>();
    const innerConfig: WaitForCallbackConfig<string> = {
      ...(config?.timeout !== undefined && { timeout: config.timeout }),
      ...(config?.heartbeatTimeout !== undefined && {
        heartbeatTimeout: config.heartbeatTimeout,
      }),
      ...(config?.retryStrategy !== undefined && {
        retryStrategy: config.retryStrategy,
      }),
      onPause: config?.onPause,
      serdes: passThrough,
    };
    const resultDeserializer: Pick<AnySerdes, "deserialize"> =
      config?.serdes ??
      (this._customCallbackDeserializerSet
        ? this._defaultCallbackDeserializer
        : passThrough);

    const outer = this._runWithExplicitId(explicitId, () =>
      this.runInChildContext<string>(
        name,
        (childCtx) => {
          if (typeof nameOrSubmitter === "function") {
            return childCtx.waitForCallback<string>(
              nameOrSubmitter,
              innerConfig,
            );
          }
          return childCtx.waitForCallback<string>(
            nameOrSubmitter,
            submitterOrConfig as WaitForCallbackSubmitterFunc<Logger>,
            innerConfig,
          );
        },
        {
          subType: OperationSubType.CALLBACK,
          // Match the native wait-for-callback container: when a default
          // callback deserializer is configured, keep the raw callback string
          // through the container with passthrough serdes. Otherwise the
          // context default serdes round-trips the raw string as JSON.
          ...(this._customCallbackDeserializerSet && {
            serdes: passThrough,
          }),
          // The inner waitForCallback already maps callback and submitter
          // errors to their native callback error types. Do not wrap them in
          // another ChildContextError at this container.
          errorMapper: (originalError) => originalError,
        },
      ),
    );

    return new DurablePromise<T>(async () => {
      const rawResult = await outer;
      return (await completeAfter(
        this.checkpoint,
        explicitId,
        () =>
          safeDeserialize(
            resultDeserializer,
            rawResult,
            explicitId,
            name,
            this._executionContext.terminationManager,
            this._executionContext.durableExecutionArn,
          ),
        {
          stepId: explicitId,
          name,
          type: OperationType.CONTEXT,
          subType: OperationSubType.CALLBACK,
          parentId: this._parentId,
        },
      )) as T;
    });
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
    const wasNotFinished = !!(
      stepData &&
      stepData.Status !== OperationStatus.SUCCEEDED &&
      stepData.Status !== OperationStatus.FAILED
    );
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
      if (
        pendingStepData &&
        pendingStepData.Status !== OperationStatus.SUCCEEDED &&
        pendingStepData.Status !== OperationStatus.FAILED
      ) {
        return new Promise<never>(() => {}); // Non-resolving promise
      }
    }
    return null;
  }

  private withModeManagement<T>(
    operation: () => Promise<T>,
    allowChildProbe = false,
  ): Promise<T> {
    return this.modeManagement.withModeManagement(
      operation,
      this.currentExplicitId(),
      allowChildProbe,
    );
  }

  private withDurableModeManagement<T>(
    operation: () => DurablePromise<T>,
    allowChildProbe = false,
  ): DurablePromise<T> {
    return this.modeManagement.withDurableModeManagement(
      operation,
      this.currentExplicitId(),
      allowChildProbe,
    );
  }

  step<T>(
    nameOrFn: string | undefined | StepFunc<T, Logger>,
    fnOrOptions?: StepFunc<T, Logger> | StepConfig<T>,
    maybeOptions?: StepConfig<T>,
  ): DurablePromise<T> {
    return this.stepInternal(undefined, nameOrFn, fnOrOptions, maybeOptions);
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
      pluginOperationName,
      nameOrFn,
      fnOrOptions,
      maybeOptions,
    );
  }

  private stepInternal<T>(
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
        this.createStepId.bind(this),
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
    });
  }

  invoke<I, O>(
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
        this.createStepId.bind(this),
        this._parentId,
        this.replayModeChecker(),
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
    });
  }

  runInChildContext<T>(
    nameOrFn: string | undefined | ChildFunc<T, Logger>,
    fnOrOptions?: ChildFunc<T, Logger> | ChildConfig<T>,
    maybeOptions?: ChildConfig<T>,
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
    return this.withDurableModeManagement(() => {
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
      const childPreserveDepth = isVirtualChild
        ? this._preserveChildDepth
        : this._preserveChildDepth === Infinity
          ? Infinity
          : Math.max(0, this._preserveChildDepth - 1);
      const blockHandler = createRunInChildContextHandler(
        this._executionContext,
        this.checkpoint,
        this.lambdaContext,
        this.createStepId.bind(this),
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
      );
      return blockHandler(nameOrFn, fnOrOptions, maybeOptions);
    }, isVirtualChild);
  }

  wait(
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
        this.createStepId.bind(this),
        this._parentId,
        this.replayModeChecker(),
        this.durableExecution.plugin,
      );
      return typeof nameOrDuration === "string"
        ? // biome-ignore lint/style/noNonNullAssertion: the (name, duration) overload requires a duration.
          waitHandler(nameOrDuration, maybeDuration!)
        : waitHandler(nameOrDuration);
    });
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
    return this.createCallbackInternal(undefined, nameOrConfig, maybeConfig);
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
      pluginOperationName,
      nameOrConfig,
      maybeConfig,
    );
  }

  private createCallbackInternal<T>(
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
        this.createStepId.bind(this),
        this.replayModeChecker(),
        this._parentId,
        () => this._defaultCallbackDeserializer,
        this.durableExecution.plugin,
        pluginOperationName,
      );
      return callbackFactory(nameOrConfig, maybeConfig);
    });
  }

  waitForCallback<T>(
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
      const waitForCallbackHandler = createWaitForCallbackHandler(
        this._executionContext,
        this.checkpoint,
        this.peekStepId.bind(this),
        this.runInChildContext.bind(this),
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
    });
  }

  waitForCondition<T>(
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
      const isExplicit = this.currentExplicitId() !== undefined;
      const waitForConditionHandler = createWaitForConditionHandler(
        this._executionContext,
        this.checkpoint,
        this.createStepId.bind(this),
        this.durableLogger,
        this._parentId,
        () => this._defaultSerdes,
        this.durableExecution.plugin,
        isExplicit,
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
    });
  }

  map<TInput, TOutput>(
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
        this._executeConcurrently.bind(this),
      );
      return mapHandler(
        nameOrItems,
        itemsOrMapFunc,
        mapFuncOrConfig,
        maybeConfig,
      );
    });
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
    validateContextUsage(
      this._stepPrefix,
      "parallel",
      this._executionContext.terminationManager,
    );
    return this.withDurableModeManagement(() => {
      const parallelHandler = createParallelHandler(
        this._executionContext,
        this._executeConcurrently.bind(this),
      );
      return parallelHandler(nameOrBranches, branchesOrConfig, maybeConfig);
    });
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
    validateContextUsage(
      this._stepPrefix,
      "_executeConcurrently",
      this._executionContext.terminationManager,
    );
    return this.withDurableModeManagement(() => {
      const concurrentExecutionHandler = createConcurrentExecutionHandler(
        this._executionContext,
        this.runInChildContext.bind(this),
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
    });
  }

  get promise(): DurableContext<Logger>["promise"] {
    return createPromiseHandler(this.runInChildContext.bind(this));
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
