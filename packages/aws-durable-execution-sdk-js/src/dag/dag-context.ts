import type { DurableLogger, StepConfig } from "../types";
import type { InternalDurableContext } from "../types/internal-context";
import {
  DagCycleError,
  DagDuplicateTaskError,
  DagForeignDependencyError,
  DagInvalidTaskNameError,
  DagRegistrationClosedError,
  DagInvalidTriggerRuleError,
  DurableOperationError,
} from "../errors/durable-error/durable-error";
import {
  type AnyTaskHandle,
  type DagConfig,
  type DagContext,
  type RegisteredTask,
  type ResolvedDeps,
  type TaskConfig,
  type TaskHandle,
  type TaskStart,
  TriggerRule,
} from "./types";

const TASK_NAME_PATTERN = /^[a-zA-Z0-9_]+$/;
const MAX_TASK_NAME_LENGTH = 100;
const TASK_ID_MARKER = "DAG_NODE_T_";

/**
 * Per-registration state. Each handle carries its registration, which supplies
 * the ownership check that rejects a handle from another DAG.
 */
interface DagRegistration {
  readonly dagId: string;
  readonly config: DagConfig | undefined;
  closed: boolean;
  firstError: DurableOperationError | undefined;
  readonly tasks: RegisteredTask[];
  readonly byName: Map<string, RegisteredTask>;
}

/**
 * Runtime task handle. It is not exported from the package entry point.
 */
class TaskHandleImpl<TName extends string, TResult>
  implements TaskHandle<TName, TResult>
{
  readonly __dagTaskName: TName;
  readonly __dagTaskResult: TResult;
  readonly taskName: TName;
  readonly task: RegisteredTask;

  constructor(
    readonly registration: DagRegistration,
    task: RegisteredTask,
    taskName: TName,
  ) {
    this.task = task;
    this.taskName = taskName;
    this.__dagTaskName = taskName;
    // The result is type-only. No task runs during registration.
    this.__dagTaskResult = undefined as TResult;
  }

  after(...deps: readonly AnyTaskHandle[]): this {
    assertRegistrationOpen(this.registration);
    for (const dep of deps) {
      assertOwnedHandle(dep, this.registration);
      this.task.orderingDeps.add(dep);
    }
    return this;
  }

  triggerRule(rule: TriggerRule): this {
    assertRegistrationOpen(this.registration);
    assertSupportedTriggerRule(this.registration, rule);
    // ALL_SUCCESS is the only accepted rule and the default, so the stored
    // rule already holds it.
    return this;
  }
}

function throwRegistrationError(
  registration: DagRegistration,
  error: DurableOperationError,
): never {
  registration.firstError ??= error;
  throw error;
}

function assertRegistrationOpen(registration: DagRegistration): void {
  if (registration.closed) {
    throwRegistrationError(
      registration,
      new DagRegistrationClosedError(
        "DAG registration is closed. Register all tasks before register returns.",
      ),
    );
  }
}

function assertSupportedTriggerRule(
  registration: DagRegistration,
  rule: TriggerRule,
): void {
  if (rule !== TriggerRule.ALL_SUCCESS) {
    throwRegistrationError(
      registration,
      new DagInvalidTriggerRuleError(
        `Trigger rule "${rule}" is not supported yet. Only "ALL_SUCCESS" is available.`,
      ),
    );
  }
}

function assertValidTaskName(
  registration: DagRegistration,
  name: string,
): void {
  if (
    typeof name !== "string" ||
    name.length < 1 ||
    name.length > MAX_TASK_NAME_LENGTH ||
    !TASK_NAME_PATTERN.test(name) ||
    name.includes(TASK_ID_MARKER)
  ) {
    throwRegistrationError(
      registration,
      new DagInvalidTaskNameError(
        `Invalid DAG task name "${String(name)}". A task name must match ^[a-zA-Z0-9_]+$, contain 1 to 100 characters, and not contain "${TASK_ID_MARKER}".`,
      ),
    );
  }
}

function assertOwnedHandle(
  handle: AnyTaskHandle,
  registration: DagRegistration,
): void {
  if (
    !(handle instanceof TaskHandleImpl) ||
    handle.registration !== registration
  ) {
    throwRegistrationError(
      registration,
      new DagForeignDependencyError(
        "A DAG dependency must be a task handle created by this DAG's registration.",
      ),
    );
  }
}

/**
 * The single internal registration path. Public task methods call this.
 *
 * It computes the task ID, validates the name and dependencies, and stores the
 * start function. It never starts the operation.
 */
function task<
  TName extends string,
  TDeps extends readonly AnyTaskHandle[],
  TResult,
>(
  registration: DagRegistration,
  name: TName,
  deps: TDeps,
  config: (StepConfig<TResult> & TaskConfig<TDeps>) | undefined,
  start: TaskStart<TResult>,
): TaskHandle<TName, TResult> {
  assertRegistrationOpen(registration);
  assertValidTaskName(registration, name);

  if (registration.byName.has(name)) {
    throwRegistrationError(
      registration,
      new DagDuplicateTaskError(
        `Duplicate DAG task name "${name}". Task names must be unique within one DAG.`,
      ),
    );
  }

  for (const dep of deps) {
    assertOwnedHandle(dep, registration);
  }

  const triggerRule =
    registration.config?.defaultTriggerRule ?? TriggerRule.ALL_SUCCESS;
  assertSupportedTriggerRule(registration, triggerRule);

  const taskId = `${registration.dagId}-${TASK_ID_MARKER}${name}`;
  const record: RegisteredTask = {
    name,
    taskId,
    // The caller can still mutate its array. Store the validated snapshot.
    dataDeps: [...deps],
    orderingDeps: new Set(),
    triggerRule,
    runIf: config?.runIf as ((deps: ResolvedDeps) => boolean) | undefined,
    start,
  };

  const handle = new TaskHandleImpl<TName, TResult>(registration, record, name);
  registration.tasks.push(record);
  registration.byName.set(name, record);
  return handle;
}

function validateAcyclic(registration: DagRegistration): void {
  const state = new Map<string, "visiting" | "visited">();
  const path: string[] = [];

  const visit = (current: RegisteredTask): void => {
    const currentState = state.get(current.name);
    if (currentState === "visited") {
      return;
    }
    if (currentState === "visiting") {
      const cycleStart = path.indexOf(current.name);
      const cycle = [...path.slice(cycleStart), current.name].join(" -> ");
      throw new DagCycleError(`DAG dependency cycle: ${cycle}.`);
    }

    state.set(current.name, "visiting");
    path.push(current.name);

    for (const dep of [...current.dataDeps, ...current.orderingDeps]) {
      // The handle owner was checked when the dependency was added. Every
      // owned handle belongs to a task in this registration.
      const depHandle = dep as TaskHandleImpl<string, unknown>;
      visit(depHandle.task);
    }

    path.pop();
    state.set(current.name, "visited");
  };

  for (const registered of registration.tasks) {
    visit(registered);
  }
}

/**
 * The DAG context passed to `register`. It exposes only task methods.
 *
 * @internal
 */
export class DagContextImpl<TLogger extends DurableLogger = DurableLogger>
  implements DagContext<TLogger>
{
  readonly registration: DagRegistration;

  constructor(
    private readonly childContext: InternalDurableContext<TLogger>,
    dagId: string,
    config: DagConfig | undefined,
  ) {
    this.registration = {
      dagId,
      config,
      closed: false,
      firstError: undefined,
      tasks: [],
      byName: new Map(),
    };
  }

  step<TName extends string, TDeps extends readonly AnyTaskHandle[], TResult>(
    name: TName,
    deps: TDeps,
    fn: (
      deps: import("./types").DepsMap<TDeps>,
      context: import("../types/logger").StepContext<TLogger>,
    ) => Promise<TResult>,
    config?: StepConfig<TResult> & TaskConfig<TDeps>,
  ): TaskHandle<TName, TResult> {
    const stepConfig: StepConfig<TResult> = { ...config };
    delete (stepConfig as { runIf?: unknown }).runIf;

    const start: TaskStart<TResult> = (taskId, resolved) =>
      this.childContext._stepWithExplicitId(
        taskId,
        name,
        (stepContext) =>
          fn(resolved as import("./types").DepsMap<TDeps>, stepContext),
        stepConfig,
      );

    return task(this.registration, name, deps, config, start);
  }

  close(): void {
    this.registration.closed = true;
  }

  validate(): void {
    if (this.registration.firstError !== undefined) {
      throw this.registration.firstError;
    }
    validateAcyclic(this.registration);
  }
}
