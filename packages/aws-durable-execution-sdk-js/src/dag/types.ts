import type {
  CompletionDecision,
  DurableLogger,
  NestingType,
  StepConfig,
} from "../types";
import type { StepContext } from "../types/logger";
import type { DurableOperationError } from "../errors/durable-error/durable-error";

/**
 * The trigger rules a task can use.
 *
 * Only `ALL_SUCCESS` is accepted until the scheduler adds the other rules.
 *
 * @experimental
 */
export const TriggerRule = {
  ALL_SUCCESS: "ALL_SUCCESS",
  ALL_FAILED: "ALL_FAILED",
  ALL_DONE: "ALL_DONE",
  ANY_SUCCESS: "ANY_SUCCESS",
  ANY_FAILED: "ANY_FAILED",
  NONE_FAILED: "NONE_FAILED",
} as const;

/**
 * A trigger rule for a DAG task.
 *
 * @experimental
 */
export type TriggerRule = (typeof TriggerRule)[keyof typeof TriggerRule];

/**
 * A task handle whose name and result type are not needed.
 *
 * @experimental
 */
export interface AnyTaskHandle {
  /**
   * Adds ordering dependencies. They order the task but add no value to its
   * resolved deps.
   *
   * @experimental
   */
  after(...deps: readonly AnyTaskHandle[]): AnyTaskHandle;

  /**
   * Sets the trigger rule. Only `ALL_SUCCESS` is accepted until the scheduler
   * supports the other rules.
   *
   * @experimental
   */
  triggerRule(rule: TriggerRule): AnyTaskHandle;
}

/**
 * A typed reference to a registered DAG task.
 *
 * @experimental
 */
export interface TaskHandle<TName extends string, TResult>
  extends AnyTaskHandle {
  /**
   * Adds ordering dependencies. They order the task but add no value to its
   * resolved deps.
   *
   * @experimental
   */
  after(...deps: readonly AnyTaskHandle[]): this;

  /**
   * Sets the trigger rule. Only `ALL_SUCCESS` is accepted until the scheduler
   * supports the other rules.
   *
   * @experimental
   */
  triggerRule(rule: TriggerRule): this;

  /** @internal Phantom field that keeps the task name in the type. */
  readonly __dagTaskName: TName;

  /** @internal Phantom field that keeps the task result in the type. */
  readonly __dagTaskResult: TResult;
}

/**
 * The result types of a task's data dependencies, keyed by task name.
 *
 * A dependency value is `undefined` when that dependency did not succeed.
 *
 * @experimental
 */
export type DepsMap<TDeps extends readonly AnyTaskHandle[]> = {
  [TDep in TDeps[number] as TDep extends TaskHandle<infer TName, unknown>
    ? TName
    : never]: TDep extends TaskHandle<string, infer TResult>
    ? TResult | undefined
    : never;
};

/**
 * Task configuration shared by every task method.
 *
 * @experimental
 */
export interface TaskConfig<TDeps extends readonly AnyTaskHandle[]> {
  /**
   * A synchronous, deterministic predicate over resolved deps. The scheduler
   * evaluates it after the trigger rule.
   */
  runIf?: (deps: DepsMap<TDeps>) => boolean;
}

/**
 * The callback of a step task. Resolved deps come first, also when the task
 * has no data dependencies.
 *
 * @experimental
 */
export type StepTaskFn<
  TDeps extends readonly AnyTaskHandle[],
  TResult,
  TLogger extends DurableLogger = DurableLogger,
> = (deps: DepsMap<TDeps>, context: StepContext<TLogger>) => Promise<TResult>;

/**
 * The DAG context passed to the registration callback.
 *
 * Inside `register` and inside a task, use only `d` and the context that the
 * task receives. An operation on an outer context fails with the SDK's context
 * usage error.
 *
 * @experimental
 */
export interface DagContext<TLogger extends DurableLogger = DurableLogger> {
  /**
   * Registers one step task.
   *
   * @param name - The task name. It must match `^[a-zA-Z0-9_]+$` and contain
   * 1 to 100 characters. It must not contain `DAG_NODE_T_`.
   * @param deps - Data dependencies. Their results are the callback's first
   * argument.
   * @param fn - The step function.
   * @param config - Native step config plus the task's `runIf` predicate.
   *
   * @experimental
   */
  step<TName extends string, TDeps extends readonly AnyTaskHandle[], TResult>(
    name: TName,
    deps: TDeps,
    fn: StepTaskFn<TDeps, TResult, TLogger>,
    config?: StepConfig<TResult> & TaskConfig<TDeps>,
  ): TaskHandle<TName, TResult>;
}

/**
 * The callback that registers a DAG's tasks.
 *
 * @experimental
 */
export type DagRegisterResult<THandles> =
  | THandles
  | void
  // biome-ignore lint/suspicious/noConfusingVoidType: spec 2.1 allows an async registration callback that resolves to void, so `Promise<THandles | void>` is required.
  | Promise<THandles | void>;

/**
 * The handle record carried by a registration callback's return type.
 *
 * A `void` or `Promise<void>` return leaves no known handles.
 *
 * @experimental
 */
export type DagRegisterHandles<TReturn> = [
  Extract<Awaited<TReturn>, Record<string, AnyTaskHandle>>,
] extends [never]
  ? Record<never, never>
  : Extract<Awaited<TReturn>, Record<string, AnyTaskHandle>>;

/**
 * The callback that registers a DAG's tasks.
 *
 * @experimental
 */
export type DagRegister<
  THandles,
  TLogger extends DurableLogger = DurableLogger,
> = (dagCtx: DagContext<TLogger>) => DagRegisterResult<THandles>;

/**
 * The status of a task in a DAG result.
 *
 * @experimental
 */
export type TaskStatus = "SUCCEEDED" | "FAILED" | "SKIPPED" | "STARTED";

/**
 * Why a task was skipped.
 *
 * @experimental
 */
export type SkipReason = "TRIGGER_RULE" | "RUN_IF_PREDICATE";

/**
 * Why a DAG completed.
 *
 * @experimental
 */
export type DagCompletionReason =
  | "ALL_COMPLETED"
  | "COMPLETED_WITH_FAILURES"
  | "MIN_SUCCESSFUL_REACHED"
  | "FAILURE_TOLERANCE_EXCEEDED"
  | "CUSTOM_COMPLETION_SUCCEEDED"
  | "CUSTOM_COMPLETION_FAILED";

/**
 * The outcome of one task.
 *
 * @experimental
 */
export interface TaskExecution<TResult> {
  readonly name: string;
  readonly status: TaskStatus;
  readonly result: TResult | undefined;
  readonly error: DurableOperationError | undefined;
  readonly skipReason: SkipReason | undefined;
}

/**
 * The result type carried by a task handle.
 *
 * @experimental
 */
export type ResultOf<THandle> =
  THandle extends TaskHandle<string, infer TResult>
    ? TResult
    : THandle extends AnyTaskHandle
      ? unknown
      : never;

/**
 * The result of a DAG.
 *
 * @experimental
 */
export interface DagResult<
  THandles extends Record<string, AnyTaskHandle> = Record<never, never>,
> {
  readonly tasks: {
    readonly [TName in keyof THandles]?: TaskExecution<
      ResultOf<THandles[TName]>
    >;
  } & Readonly<Record<string, TaskExecution<unknown> | undefined>>;

  /**
   * Returns every task that succeeded.
   *
   * @experimental
   */
  succeeded(): TaskExecution<unknown>[];

  /**
   * Returns every task that failed.
   *
   * @experimental
   */
  failed(): TaskExecution<unknown>[];

  /**
   * Returns every task that was skipped.
   *
   * @experimental
   */
  skipped(): TaskExecution<unknown>[];
  readonly successCount: number;
  readonly failureCount: number;
  readonly skippedCount: number;
  readonly totalCount: number;
  readonly completionReason: DagCompletionReason;

  /**
   * Throws the first task error if any task failed.
   *
   * @experimental
   */
  throwIfError(): void;
}

/**
 * The snapshot passed to a DAG custom completion predicate.
 *
 * @experimental
 */
export interface DagCompletionSnapshot {
  readonly successCount: number;
  readonly failureCount: number;
  readonly skippedCount: number;
  readonly startedCount: number;
  readonly totalCount: number;
  readonly taskStatuses: Readonly<Record<string, TaskStatus>>;
}

/**
 * Early-completion rules for a DAG.
 *
 * @experimental
 */
export type DagCompletionConfig =
  | {
      minSuccessful?: number;
      toleratedFailureCount?: number;
      toleratedFailurePercentage?: number;
      shouldComplete?: never;
    }
  | {
      shouldComplete: (snapshot: DagCompletionSnapshot) => CompletionDecision;
      minSuccessful?: never;
      toleratedFailureCount?: never;
      toleratedFailurePercentage?: never;
    };

/**
 * Configuration for a DAG.
 *
 * @experimental
 */
export interface DagConfig {
  /**
   * Maximum number of task operations running at once. Defaults to 40.
   * A value below 1 is invalid.
   */
  maxConcurrency?: number;

  /** Early-completion rules. */
  completionConfig?: DagCompletionConfig;

  /** Trigger rule for tasks that do not call `triggerRule`. */
  defaultTriggerRule?: TriggerRule;

  /** Default nesting for map and parallel tasks. */
  nesting?: NestingType;
}

/**
 * The resolved dependency values a task passes to its operation.
 *
 * @internal
 */
export type ResolvedDeps = Readonly<Record<string, unknown>>;

/**
 * Starts a registered task's native operation under its task ID.
 *
 * @internal
 */
export type TaskStart<TResult = unknown> = (
  taskId: string,
  deps: ResolvedDeps,
) => import("../types").DurablePromise<TResult>;

/**
 * One registered task.
 *
 * @internal
 */
export interface RegisteredTask {
  readonly name: string;
  readonly taskId: string;
  readonly dataDeps: readonly AnyTaskHandle[];
  readonly orderingDeps: Set<AnyTaskHandle>;
  triggerRule: TriggerRule;
  runIf: ((deps: ResolvedDeps) => boolean) | undefined;
  readonly start: TaskStart;
}
