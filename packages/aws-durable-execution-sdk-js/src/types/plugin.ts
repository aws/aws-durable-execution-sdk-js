import type { DurableExecutionInvocationOutput } from "./core";

/**
 * Status enumeration for plugin invocation end hooks.
 *
 * This enum is separate from the core InvocationStatus and provides
 * richer status information for plugin authors, including a RETRYING
 * state that indicates the Lambda runtime will automatically retry.
 */
export const PluginInvocationStatus = {
  SUCCEEDED: "SUCCEEDED",
  FAILED: "FAILED",
  PENDING: "PENDING",
  /**
   * The invocation ended with an invocation error, so Lambda normally invokes
   * again.
   *
   * A retry does not always follow. The execution can be stopped, or reach its
   * execution timeout, while a step runs. On Lambda Managed Instances the
   * invocation keeps running, and the service then rejects its next
   * checkpoint. The SDK cannot tell that rejection from one that Lambda
   * retries, so it reports `RETRYING`, and no later invocation comes. So in
   * `onInvocationEnd`, end every operation that is still in progress or
   * retrying, with its status in `info.operations`. Do not wait for a later
   * invocation to end it.
   */
  RETRYING: "RETRYING",
} as const;

export type PluginInvocationStatus =
  (typeof PluginInvocationStatus)[keyof typeof PluginInvocationStatus];

/**
 * Status values for durable operations.
 *
 * These represent the lifecycle states that an operation can be in
 * during durable execution.
 */
export const PluginOperationStatus = {
  STARTED: "STARTED",
  READY: "READY",
  PENDING: "PENDING",
  SUCCEEDED: "SUCCEEDED",
  FAILED: "FAILED",
  TIMED_OUT: "TIMED_OUT",
  STOPPED: "STOPPED",
  CANCELLED: "CANCELLED",
} as const;

export type PluginOperationStatus =
  (typeof PluginOperationStatus)[keyof typeof PluginOperationStatus];

/**
 * Information about a durable operation.
 */
export interface OperationInfo {
  id: string;
  name?: string | undefined;
  type: string;
  subType?: string | undefined;
  parentId?: string | undefined;
  status?: PluginOperationStatus | undefined;
  startTimestamp?: Date | undefined;
  endTimestamp?: Date | undefined;
  result?: string | undefined;
  /**
   * Error details, when available. Checkpoint-derived metadata can omit this
   * field when wire error data is missing or empty, including during replay
   * and `onOperationChange`. A lifecycle hook may also supply a runtime error.
   *
   * Use `status` to identify an operation failure; absence of `error` does not
   * imply success. Supplied partial error details are retained, including
   * explicitly empty strings or an empty stack trace.
   */
  error?: Error | undefined;
  /**
   * The current attempt number for the operation (1-based), when applicable
   * (e.g. steps). Sourced from the checkpointed step details.
   */
  attempt?: number | undefined;
  isReplay: boolean;
}

/**
 * Information provided when a durable operation ends.
 */
export interface OperationEndInfo extends OperationInfo {
  error?: Error | undefined;
}

/**
 * Information about an operation attempt.
 */
export interface AttemptInfo extends OperationInfo {
  attempt: number;
}

/**
 * Possible outcomes for an operation attempt.
 */
export const AttemptEndInfoOutcome = {
  SUCCEEDED: "SUCCEEDED",
  FAILED: "FAILED",
} as const;

export type AttemptEndInfoOutcome =
  (typeof AttemptEndInfoOutcome)[keyof typeof AttemptEndInfoOutcome];

/**
 * Information provided when an operation attempt ends.
 */
export interface AttemptEndInfo extends AttemptInfo {
  outcome: AttemptEndInfoOutcome;
  error?: Error | undefined;
}

/**
 * Base information identifying a durable execution invoke.
 */
export interface InvocationBaseInfo {
  requestId: string;
  executionArn: string;
  executionInput: unknown;
  operations: Record<string, OperationInfo>;
  /**
   * The timestamp when the overall durable execution was first started,
   * as reported by the backend. This remains the same across all
   * invocations (including replays) of a given execution.
   */
  executionStartTimestamp?: Date | undefined;
}

/**
 * Information about a durable execution invocation, including whether it is
 * the first invocation (execution mode) or a subsequent replay.
 */
export interface InvocationInfo extends InvocationBaseInfo {
  /**
   * Invocation-local X-Ray header supplied by the Lambda runtime (including LMI).
   * An empty string means the runtime exposes the carrier but has no header,
   * or the optional carrier could not be safely read. Omission preserves legacy
   * environment fallback when no carrier is available.
   */
  xRayTraceId?: string;
  isFirstInvocation: boolean;
  /**
   * Operations that were updated externally between the previous invocation and this one
   * (e.g., a wait timer expired, a callback was received, or a chained invoke completed).
   *
   * This is a subset of `operations` containing only those whose status changed since the
   * last checkpoint. On the first invocation this will be an empty record.
   *
   * Populated from the `UpdatedOperationIds` field in the durable Lambda invocation input.
   */
  updatedOperations: Record<string, OperationInfo>;
}

/**
 * Information provided when a durable execution invocation ends, including
 * the invocation status and contextual details about the outcome.
 */
export interface InvocationEndInfo extends InvocationBaseInfo {
  status: PluginInvocationStatus;
  executionResult?: unknown;
  executionError?: Error | undefined;
}

/**
 * Information provided when operations change during execution.
 */
export interface OperationChangeInfo {
  executionArn: string;
  updatedOperations: Record<string, OperationInfo>;
  operations: Record<string, OperationInfo>;
}

/**
 * Plugin interface for instrumenting durable execution lifecycle events.
 *
 * @remarks
 * **Hooks do not block operations.** The SDK calls each operation hook
 * (`onOperationStart`, `onOperationEnd`, `onOperationAttemptStart`,
 * `onOperationAttemptEnd` and `onOperationChange`) and continues without
 * waiting for the promise it returns. A slow hook therefore cannot delay an
 * operation, and cannot hold off the invocation's suspension.
 *
 * - The synchronous part of a hook still runs before the SDK continues. Hooks
 *   are called in lifecycle order. For nested operations that order is
 *   `parent start → child start → child end → parent end`. A plugin can rely on
 *   state that a hook sets synchronously, for example a span that a later
 *   `wrap` hook looks up.
 * - The order applies to the calls, not to the asynchronous work the hooks
 *   start. That work can overlap and finish in any order. For example, a slow
 *   `onOperationEnd` for a child can finish after the parent's. A plugin that
 *   needs its asynchronous work in order must queue it itself.
 * - `onInvocationStart` is still awaited. It runs before any operation, so
 *   waiting for it delays no operation, and a plugin can finish its setup
 *   there.
 * - The `wrap` hooks run the customer's function and stay inline. If a `wrap`
 *   hook throws or rejects for its own reasons, the SDK continues with the
 *   wrappers inside it and the customer function, and uses their result. So
 *   one failing wrapper does not skip another plugin's wrapper. An error from
 *   the customer function always reaches the caller.
 *
 * **Drain.** Before it calls `onInvocationEnd`, the SDK waits for the
 * asynchronous work of every earlier hook to settle. It then waits for
 * `onInvocationEnd` itself. Two deadlines bound these waits:
 *
 * 1. The drain of earlier hook work stops 500 ms before the invocation's
 *    deadline.
 * 2. The wait for `onInvocationEnd` stops 50 ms before the deadline, so the SDK
 *    can still return the Lambda response.
 *
 * So `onInvocationEnd` keeps its time even when earlier hook work is slow, and
 * an invocation that ends close to its timeout still flushes. Work that has not
 * settled by its deadline is abandoned, and the invocation returns. On standard
 * Lambda the execution environment is then frozen, so abandoned work may never
 * complete. On Lambda Managed Instances the environment keeps running, so
 * abandoned work keeps running too. If the context reports no deadline, both
 * waits last until everything settles.
 *
 * Errors thrown or promises rejected by any hook are swallowed by the SDK and
 * never affect the execution outcome.
 *
 * **Lambda Managed Instances.** On Lambda Managed Instances (LMI), the
 * execution environment does not freeze between invocations. Several
 * invocations run at the same time in one Node.js worker. Code from an ended
 * invocation can keep running and keep calling its plugin's hooks. So a plugin
 * follows these rules:
 *
 * 1. A hook can run after `onInvocationEnd`. The plugin ignores that call. It
 *    never changes the spans or buffers of another invocation.
 * 2. A `wrap` hook calls `fn` exactly once, inline, and returns its result. It
 *    never stores `fn` to call later.
 * 3. Every export has its own timeout. The SDK does not wait for operation
 *    hooks. An export without a timeout keeps its sockets and timers open while
 *    the environment keeps running. Node.js `fetch` waits up to 300 seconds for
 *    a response by default.
 * 4. `onInvocationEnd` finishes before the deadline. It starts no work that
 *    needs the invocation to keep running.
 * 5. Plugin state lives on the instance. It never lives in module-level maps
 *    keyed by execution ARN.
 * 6. `RETRYING` does not promise a later invocation. A stop or an execution
 *    timeout during a step can end the last invocation with `RETRYING`. So
 *    `onInvocationEnd` ends every operation that is still in progress or
 *    retrying, with its status in `info.operations`. See
 *    {@link PluginInvocationStatus}.
 *
 * {@link DurableInstrumentationPluginFactory} states the rule for the factory.
 */
export interface DurableInstrumentationPlugin {
  /**
   * Synchronously supplies SDK-owned metadata for a prospective chained invoke.
   * Omit the hook or return undefined for no metadata. The collector isolates
   * plugin failures and keeps the first non-null value for each supported field.
   *
   * Called only when preparing a new invoke START, before checkpoint serialization.
   * Replaying a persisted START does not call the hook. An uncommitted START can
   * call it again on retry, so implementations must use the stable input identity
   * and avoid side effects. Transport requires the Lambda model and backend to
   * support ChainedInvokeOptions.XAmznTraceId.
   */
  providePropagationMetadata?(
    input: PropagationInput,
  ): PropagationMetadata | undefined;
  /**
   * Called once when an invocation starts, before the handler runs. The SDK
   * awaits this hook, so a plugin can finish its setup here.
   */
  onInvocationStart?(info: InvocationInfo): Promise<void>;
  /**
   * Wraps the whole invocation. Call `fn` exactly once, inline, and return its
   * result.
   */
  wrapInvocation?(
    info: InvocationInfo,
    fn: () => Promise<DurableExecutionInvocationOutput>,
  ): Promise<DurableExecutionInvocationOutput>;
  /**
   * Called once when a durable execution invocation ends, with the final
   * status and outcome details.
   *
   * The SDK calls this hook after the asynchronous work of every earlier hook
   * has settled, or after that wait reached its own deadline, 500 ms before the
   * invocation's deadline. The SDK then **awaits** this hook until 50 ms before
   * the invocation's deadline. If the hook has not settled by then, the SDK
   * returns the response without waiting further.
   *
   * @remarks
   * Time spent here increases the wall-clock duration of the current Lambda
   * invocation. Errors thrown (or rejected promises) are swallowed by the SDK
   * and never affect the execution outcome.
   *
   * Do not start fire-and-forget work here and leave it un-awaited. This hook
   * runs right before the Lambda response is returned. On standard Lambda the
   * environment is frozen right after that, so such work does not complete. On
   * Lambda Managed Instances the environment keeps running, so such work runs
   * after the invocation ended, next to other invocations. This is the place to
   * flush exporters and other buffered work.
   *
   * @param info - Details about the completed invocation, including status,
   * result or error, input, and operations.
   */
  onInvocationEnd?(info: InvocationEndInfo): Promise<void>;
  /**
   * Called when an operation starts. On replay it is also called for an
   * operation that started in an earlier invocation and has not finished, with
   * `isReplay` set to `true`. It is not called for an operation that finished
   * in an earlier invocation. `InvocationInfo.operations` lists those
   * operations. The SDK does not wait for the returned promise.
   */
  onOperationStart?(info: OperationInfo): Promise<void>;
  /**
   * Wraps the function that runs in a child context, for example the function
   * passed to `runInChildContext`. Call `fn` exactly once, inline, and return
   * its result.
   */
  wrapChildContextFn?(info: OperationInfo, fn: CustomerFn): CustomerFnResult;
  /**
   * Called when an operation ends, with its outcome. The SDK does not wait for
   * the returned promise.
   */
  onOperationEnd?(info: OperationEndInfo): Promise<void>;
  /**
   * Called before each attempt of a `step`, and before each check of a
   * `waitForCondition`. The SDK does not wait for the returned promise.
   */
  onOperationAttemptStart?(info: AttemptInfo): Promise<void>;
  /**
   * Wraps the function of one attempt of a `step`, or of one check of a
   * `waitForCondition`. Call `fn` exactly once, inline, and return its result.
   */
  wrapOperationAttemptFn?(info: AttemptInfo, fn: CustomerFn): CustomerFnResult;
  /**
   * Called after each attempt of a `step`, and after each check of a
   * `waitForCondition`, with the outcome of that attempt. The SDK does not wait
   * for the returned promise.
   */
  onOperationAttemptEnd?(info: AttemptEndInfo): Promise<void>;
  /**
   * Called when a checkpoint response changes the status of one or more
   * operations. `info.updatedOperations` holds the changed operations, and
   * `info.operations` holds every operation the SDK knows. The SDK does not
   * wait for the returned promise.
   */
  onOperationChange?(info: OperationChangeInfo): Promise<void>;
  /**
   * Returns fields that the default logger adds to each log entry, for example
   * a trace ID. The SDK calls it for every entry, so keep it synchronous and
   * cheap. Return `undefined` to add no fields. The SDK ignores errors from
   * this hook.
   */
  enrichLogContext?(): Record<string, string | number | boolean> | undefined;
}

/**
 * Immutable identity of a prospective chained-invoke operation.
 */
export interface PropagationInput {
  readonly executionArn: string;
  readonly operationId: string;
  readonly parentOperationId?: string | undefined;
  readonly targetFunctionName: string;
}

/**
 * SDK-owned propagation values, independent of Lambda wire and OTel types.
 */
export interface PropagationMetadata {
  readonly xAmznTraceId?: string;
}

/**
 * Creates the plugin instance that serves a single durable execution invocation.
 *
 * @remarks
 * This is the only way to install a plugin. The SDK calls
 * {@link DurableInstrumentationPluginFactory.createPlugin} once per invocation,
 * so every instance it returns is used by exactly one invocation: created
 * before that invocation's first hook fires and dropped when the invocation
 * returns. Nothing an instance holds survives into the next invocation, so an
 * instance never has to key its per-execution state by execution ARN, and two
 * executions running concurrently in one execution environment (as Lambda
 * Managed Instances makes routine) cannot observe each other's state.
 *
 * So `createPlugin` returns a new instance on every call. It never returns a
 * cached or shared instance. A shared instance would serve several
 * invocations, and on Lambda Managed Instances those invocations run at the
 * same time.
 *
 * State that belongs to the execution environment rather than to one
 * invocation — a shared exporter, a tracer provider, a scheduler — belongs on
 * the factory itself or in its closure, where it outlives the instances the
 * factory hands out.
 *
 * `createPlugin` receives the same {@link InvocationInfo} object that is then
 * passed to {@link DurableInstrumentationPlugin.onInvocationStart}, so an
 * instance can take its identity at construction rather than waiting for the
 * first hook.
 *
 * Errors thrown by `createPlugin` are contained exactly like errors thrown by a
 * plugin hook: the invocation proceeds without that plugin and the execution
 * outcome is unaffected. The same holds for a `createPlugin` that returns
 * nothing. Factories must return synchronously. Promise-like results are
 * unsupported and skipped; their rejections are observed to preserve error
 * isolation for JavaScript providers.
 *
 * A package that supports environment-based plugin loading exports one of these
 * factories as `durableExecutionPluginProvider`; the SDK loads only the modules
 * listed in `DURABLE_EXECUTION_PLUGINS`.
 *
 * This is an object with a method rather than a bare function so that later
 * additions to the contract stay additive. A hook that belongs to the process
 * rather than to one invocation — flushing on execution environment shutdown,
 * for example — can be added here as an optional second member, which every
 * existing factory keeps satisfying. A function type has nowhere to put such a
 * member, so adding one would have to change the type's kind, and that is a
 * breaking change for every caller.
 *
 * @example
 * ```typescript
 * const exporter = new Exporter(); // shared by every invocation
 *
 * export const handler = withDurableExecution(myHandler, {
 *   plugins: [
 *     { createPlugin: (info) => new MyPlugin(exporter, info.executionArn) },
 *   ],
 * });
 * ```
 */
export interface DurableInstrumentationPluginFactory<
  Plugin extends DurableInstrumentationPlugin = DurableInstrumentationPlugin,
> {
  /**
   * Synchronously creates the plugin instance for the described invocation.
   *
   * @param info - The invocation the returned instance will observe. This is
   * the same object {@link DurableInstrumentationPlugin.onInvocationStart}
   * receives.
   * @returns The plugin instance serving this invocation, and no other, or
   * `null` or `undefined` to skip instrumentation for this invocation.
   */
  createPlugin(info: InvocationInfo): Plugin | null | undefined;
}

/**
 * Callback types used by the plugin wrapper hooks.
 */
export type CustomerFnResult = unknown;
export type CustomerFn = () => CustomerFnResult;

/**
 * Opt-in registration metadata key. Ordinary plugin properties remain untouched.
 * Symbol.for keeps the protocol shared across application and Lambda-layer copies.
 */
export const DURABLE_INSTRUMENTATION_PLUGIN_REGISTRATION = Symbol.for(
  "aws.lambda.durable.instrumentation.plugin-registration",
);

/**
 * Optional registration protocol, separate from the hook interface. An
 * `exclusiveGroup` declared on a created plugin is checked on every invocation,
 * so it also holds when the factory is wrapped.
 */
export interface RegisteredDurableInstrumentationPlugin
  extends DurableInstrumentationPlugin {
  readonly [DURABLE_INSTRUMENTATION_PLUGIN_REGISTRATION]: {
    readonly name: string;
    readonly exclusiveGroup?: string;
  };
}

/**
 * Factory registration is checked without constructing a plugin. Every declared
 * group on the factory's prototype chain applies; an own declaration adds a
 * constraint rather than replacing an inherited one. Diagnostics retain the
 * nearest declared registration name.
 */
export interface RegisteredDurableInstrumentationPluginFactory
  extends DurableInstrumentationPluginFactory {
  readonly [DURABLE_INSTRUMENTATION_PLUGIN_REGISTRATION]: RegisteredDurableInstrumentationPlugin[typeof DURABLE_INSTRUMENTATION_PLUGIN_REGISTRATION];
}
