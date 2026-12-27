import type { DurableLogger, NestingType, StepConfig } from "../types";
import type { StepContext } from "../types/logger";
import type { DurableOperationError } from "../errors/durable-error/durable-error";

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
 * Do not keep the DAG context or a task handle for registration after
 * `register` returns. A task method or chainable handle method called after
 * that throws `DagRegistrationClosedError`.
 *
 * @experimental
 */
export interface DagContext<TLogger extends DurableLogger = DurableLogger> {
  /**
   * Registers one step task.
   *
   * @param name - The task name. It must match `^[a-zA-Z0-9_]+$` and contain
   * 1 to 100 characters. It must not contain `DAG_NODE_T_`. A name built from
   * an ID such as a UUID or an ARN must be mapped to these characters. The
   * mapping must not map two IDs to the same name. A duplicate name fails with
   * `DagDuplicateTaskError`.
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
 * The return type of a DAG registration callback: a handle record, `void`, or a promise of either.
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
export type TaskStatus = "SUCCEEDED" | "FAILED" | "SKIPPED";

/**
 * Why a task was skipped.
 *
 * @experimental
 */
export type SkipReason =
  | "TRIGGER_RULE"
  | "UPSTREAM_FAILED"
  | "RUN_IF_PREDICATE";

/**
 * Why a DAG completed.
 *
 * @experimental
 */
export type DagCompletionReason = "ALL_COMPLETED" | "COMPLETED_WITH_FAILURES";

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

/** `true` when `T` is a union of more than one member. */
type IsUnion<T, TAll = T> = T extends unknown
  ? [TAll] extends [T]
    ? false
    : true
  : never;

/**
 * `TName` when it is one fixed string, otherwise `never`. `string`, a pattern
 * such as `` `charge_${string}` ``, and a union are not fixed.
 */
type FixedName<TName extends string> =
  Record<never, never> extends Record<TName, unknown>
    ? never
    : true extends IsUnion<TName>
      ? never
      : TName;

/**
 * The result of a DAG.
 *
 * @experimental
 */
export interface DagResult<
  THandles extends Record<string, AnyTaskHandle> = Record<never, never>,
> {
  /**
   * Every task, keyed by task name. A handle returned by `register` adds a
   * typed entry under its task name, not under its key in the returned record.
   * It adds the entry only when the name is one fixed string. A name built at
   * run time, such as `` `charge_${id}` ``, uses the optional `unknown` entry.
   */
  readonly tasks: {
    readonly [TKey in keyof THandles as THandles[TKey] extends TaskHandle<
      infer TName,
      unknown
    >
      ? FixedName<TName>
      : never]: TaskExecution<ResultOf<THandles[TKey]>>;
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
   * Throws the native error of the first failed task, in registration order.
   *
   * @experimental
   */
  throwIfError(): void;
}

/**
 * Configuration for a DAG.
 *
 * @experimental
 */
export interface DagConfig {
  /**
   * Maximum number of task operations running at once. Defaults to 40.
   * It must be a whole number of at least 1.
   */
  maxConcurrency?: number;

  /** Default nesting for map tasks. */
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
  runIf: ((deps: ResolvedDeps) => boolean) | undefined;
  readonly start: TaskStart;
}
