import type { StepFunc, StepConfig } from "./step";
import type {
  CreateCallbackConfig,
  CreateCallbackResult,
  WaitForCallbackConfig,
  WaitForCallbackSubmitterFunc,
} from "./callback";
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

  /**
   * Runs one existing operation under a caller-supplied logical ID.
   * The call does not advance the context's counter.
   */
  _runWithExplicitId<TOutput>(
    explicitId: string,
    operation: () => DurablePromise<TOutput>,
  ): DurablePromise<TOutput>;

  /**
   * `waitForCallback` variant that wraps the native wait-for-callback shape in
   * an outer callback container under the supplied ID.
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
