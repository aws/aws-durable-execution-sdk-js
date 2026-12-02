import type { Serdes } from "../utils/serdes/serdes";
import type { RetryDecision, StepPauseInfo } from "./step";
import type { WaitForCallbackContext } from "./logger";
import type { Duration } from "./core";
import { DurablePromise } from "./durable-promise";
import type { DurableLogger } from "./durable-logger";

/**
 * Configuration options for createCallback operations
 *
 * @public
 */
export interface CreateCallbackConfig<TOutput = string> {
  /** Maximum time to wait for callback submission */
  timeout?: Duration | undefined;
  /** Heartbeat timeout to detect stalled callback operations */
  heartbeatTimeout?: Duration | undefined;
  /** Deserialization configuration for callback data */
  serdes?: Omit<Serdes<TOutput>, "serialize">;
  /**
   * Subtype recorded in the checkpoint, in replay validation, and in plugin
   * events. The default is `"Callback"`.
   *
   * A custom operation built from callbacks uses this to label its callbacks,
   * so history and plugins can filter them without parsing names. The service
   * accepts 1 to 32 characters from `[a-zA-Z0-9-_]`. An empty string selects
   * the default.
   *
   * Replay compares the subtype with the checkpoint. So changing the subtype
   * of an existing callback is a breaking change for executions in flight.
   */
  subType?: string;
}

/**
 * Configuration options for waitForCallback operations
 *
 * @public
 */
export interface WaitForCallbackConfig<TOutput = string> {
  /** Maximum time to wait for callback */
  timeout?: Duration;
  /** Heartbeat timeout to detect stalled operations */
  heartbeatTimeout?: Duration;
  /** Strategy for retrying failed callback submissions */
  retryStrategy?: (error: Error, attemptCount: number) => RetryDecision;
  /**
   * Runs after the submitter step paused the execution, before the SDK ends the invocation.
   *
   * @remarks
   * Works like `StepConfig.onPause` for the submitter step. The submitter step has no
   * name, so `stepName` is undefined. Only a `retryStrategy` that returns `pause: true` can
   * pause the submitter step.
   *
   * @experimental This option is experimental and may be changed or removed in future releases.
   */
  onPause?: ((info: StepPauseInfo) => Promise<void> | void) | undefined;
  /** Deserialization configuration for callback data */
  serdes?: Omit<Serdes<TOutput>, "serialize">;
}

/**
 * @public
 */
export type CreateCallbackResult<T = string> = [DurablePromise<T>, string];

/**
 * Function that submits a callback ID to an external system
 * @param callbackId - Unique identifier for the callback that should be submitted to external system
 * @param context - Context for logging and other operations during callback submission
 * @returns Promise that resolves when the callback ID has been successfully submitted
 *
 * @public
 */
export type WaitForCallbackSubmitterFunc<TLogger extends DurableLogger> = (
  callbackId: string,
  context: WaitForCallbackContext<TLogger>,
) => Promise<void>;
