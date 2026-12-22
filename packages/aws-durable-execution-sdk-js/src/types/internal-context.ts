import type { StepFunc, StepConfig } from "./step";
import type { ChildFunc, ChildConfig } from "./child-context";
import type {
  CreateCallbackConfig,
  CreateCallbackResult,
  WaitForCallbackConfig,
  WaitForCallbackSubmitterFunc,
} from "./callback";
import type { InvokeConfig } from "./invoke";
import type {
  WaitForConditionCheckFunc,
  WaitForConditionConfig,
} from "./wait-condition";
import type {
  BatchResult,
  MapConfig,
  MapFunc,
  NamedParallelBranch,
  ParallelConfig,
  ParallelFunc,
} from "./batch";
import type { Duration } from "./core";
import { DurablePromise } from "./durable-promise";
import type { DurableLogger } from "./durable-logger";

/**
 * Internal context extension, implemented by `DurableContextImpl`, not part
 * of the public `DurableContext` contract.
 *
 * @remarks
 * Holds the internal operation variants the SDK uses for plugin-only labels
 * and for running an existing operation under a caller-supplied ID. They are
 * never checkpointed as extra operations and are not exported publicly.
 *
 * @internal
 */
export interface InternalDurableContext<
  TLogger extends DurableLogger = DurableLogger,
> {
  /** `createCallback` variant that forwards a plugin-only operation name. */
  _createCallbackWithPluginOperationName<TOutput = string>(
    pluginOperationName: string | undefined,
    config?: CreateCallbackConfig<TOutput>,
  ): DurablePromise<CreateCallbackResult<TOutput>>;

  /** `step` variant that forwards a plugin-only operation name. */
  _stepWithPluginOperationName<TOutput>(
    pluginOperationName: string | undefined,
    fn: StepFunc<TOutput, TLogger>,
    config?: StepConfig<TOutput>,
  ): DurablePromise<TOutput>;

  /** `step` variant that runs under a caller-supplied logical ID. */
  _stepWithExplicitId<TOutput>(
    explicitId: string,
    nameOrFn: string | undefined | StepFunc<TOutput, TLogger>,
    fnOrOptions?: StepFunc<TOutput, TLogger> | StepConfig<TOutput>,
    maybeOptions?: StepConfig<TOutput>,
  ): DurablePromise<TOutput>;

  /** `wait` variant that runs under a caller-supplied logical ID. */
  _waitWithExplicitId(
    explicitId: string,
    nameOrDuration: string | Duration,
    maybeDuration?: Duration,
  ): DurablePromise<void>;

  /** `invoke` variant that runs under a caller-supplied logical ID. */
  _invokeWithExplicitId<I, O>(
    explicitId: string,
    nameOrFuncId: string,
    funcIdOrInput?: string | I,
    inputOrConfig?: I | InvokeConfig<I, O>,
    maybeConfig?: InvokeConfig<I, O>,
  ): DurablePromise<O>;

  /** `waitForCondition` variant that runs under a caller-supplied logical ID. */
  _waitForConditionWithExplicitId<TOutput>(
    explicitId: string,
    nameOrCheckFunc:
      | string
      | undefined
      | WaitForConditionCheckFunc<TOutput, TLogger>,
    checkFuncOrConfig?:
      | WaitForConditionCheckFunc<TOutput, TLogger>
      | WaitForConditionConfig<TOutput>,
    maybeConfig?: WaitForConditionConfig<TOutput>,
  ): DurablePromise<TOutput>;

  /**
   * `runInChildContext` variant that runs the child context under a
   * caller-supplied logical ID.
   */
  _runInChildContextWithExplicitId<TOutput>(
    explicitId: string,
    nameOrFn: string | undefined | ChildFunc<TOutput, TLogger>,
    fnOrOptions?: ChildFunc<TOutput, TLogger> | ChildConfig<TOutput>,
    maybeOptions?: ChildConfig<TOutput>,
  ): DurablePromise<TOutput>;

  /** `map` variant that runs its container under a caller-supplied logical ID. */
  _mapWithExplicitId<TInput, TOutput>(
    explicitId: string,
    nameOrItems: string | undefined | TInput[],
    itemsOrMapFunc: TInput[] | MapFunc<TInput, TOutput, TLogger>,
    mapFuncOrConfig?:
      | MapFunc<TInput, TOutput, TLogger>
      | MapConfig<TInput, TOutput>,
    maybeConfig?: MapConfig<TInput, TOutput>,
  ): DurablePromise<BatchResult<TOutput>>;

  /**
   * `parallel` variant that runs its container under a caller-supplied logical
   * ID.
   */
  _parallelWithExplicitId<TOutput>(
    explicitId: string,
    nameOrBranches:
      | string
      | undefined
      | (
          | ParallelFunc<TOutput, TLogger>
          | NamedParallelBranch<TOutput, TLogger>
        )[],
    branchesOrConfig?:
      | (
          | ParallelFunc<TOutput, TLogger>
          | NamedParallelBranch<TOutput, TLogger>
        )[]
      | ParallelConfig<TOutput>,
    maybeConfig?: ParallelConfig<TOutput>,
  ): DurablePromise<BatchResult<TOutput>>;

  /** `createCallback` variant that runs under a caller-supplied logical ID. */
  _createCallbackWithExplicitId<TOutput>(
    explicitId: string,
    nameOrConfig?: string | CreateCallbackConfig<TOutput>,
    maybeConfig?: CreateCallbackConfig<TOutput>,
  ): DurablePromise<CreateCallbackResult<TOutput>>;

  /**
   * The logical ID of this context. A child context uses its parent's
   * operation ID, which is also the prefix of its own operation IDs.
   */
  _getStepPrefix(): string | undefined;

  /**
   * Fails the execution with an error that the caller cannot catch. The
   * invocation answers FAILED with this error.
   */
  _failExecution(error: Error): void;

  /**
   * `waitForCallback` variant that runs its native wait-for-callback child
   * context under a caller-supplied logical ID.
   */
  _waitForCallbackWithExplicitId<TOutput>(
    explicitId: string,
    nameOrSubmitter?:
      | string
      | undefined
      | WaitForCallbackSubmitterFunc<TLogger>,
    submitterOrConfig?:
      | WaitForCallbackSubmitterFunc<TLogger>
      | WaitForCallbackConfig<TOutput>,
    maybeConfig?: WaitForCallbackConfig<TOutput>,
  ): DurablePromise<TOutput>;
}
