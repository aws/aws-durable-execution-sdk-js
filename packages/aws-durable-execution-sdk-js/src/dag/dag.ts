import {
  type DurableContext,
  type DurableLogger,
  OperationSubType,
} from "../types";
import { DurablePromise } from "../types";
import type { InternalDurableContext } from "../types/internal-context";
import {
  ChildContextError,
  DagCycleError,
  DagDuplicateTaskError,
  DagForeignDependencyError,
  DagInvalidTaskNameError,
  DagNotImplementedError,
  DagRegistrationClosedError,
  DurableOperationError,
} from "../errors/durable-error/durable-error";
import { DagContextImpl } from "./dag-context";
import type {
  AnyTaskHandle,
  DagConfig,
  DagContext,
  DagRegisterHandles,
  DagRegisterResult,
  DagResult,
} from "./types";

type DagErrorConstructor = new (
  message?: string,
  cause?: Error,
  errorData?: string,
) => DurableOperationError;

// Only the DAG child context decodes these names. Other operations keep
// their own error class for a user error with the same name.
const DAG_ERRORS = new Map<string, DagErrorConstructor>([
  ["DagInvalidTaskNameError", DagInvalidTaskNameError],
  ["DagDuplicateTaskError", DagDuplicateTaskError],
  ["DagForeignDependencyError", DagForeignDependencyError],
  ["DagCycleError", DagCycleError],
  ["DagRegistrationClosedError", DagRegistrationClosedError],
  ["DagNotImplementedError", DagNotImplementedError],
]);

function mapDagError(error: DurableOperationError): DurableOperationError {
  const DagError = error.cause && DAG_ERRORS.get(error.cause.name);
  return DagError
    ? new DagError(error.message, error.cause, error.errorData)
    : new ChildContextError(error.message, error);
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof (value as { then?: unknown } | null | undefined)?.then === "function"
  );
}

/**
 * Registers a DAG and runs it as a child context with subtype `Dag`.
 *
 * Registration errors fail the DAG before any task runs. They keep their own
 * types. Any other error thrown from `register` reaches the caller as a
 * `ChildContextError`, as with `runInChildContext`. Execution is not
 * implemented yet, so a valid registration fails with an internal
 * not-implemented error.
 *
 * Inside `register` and inside a task, use only `d` and the context that the
 * task receives. An operation on an outer context fails with the SDK's context
 * usage error.
 *
 * Do not keep the DAG context or a task handle for registration after
 * `register` returns. A task method or chainable handle method called after
 * that throws `DagRegistrationClosedError`.
 *
 * Do not catch errors from DAG task methods inside `register`. A caught
 * registration error leaves the DAG in a state the SDK does not check.
 *
 * @experimental
 */
export function dag<
  THandles extends Record<string, AnyTaskHandle> = Record<never, never>,
  TLogger extends DurableLogger = DurableLogger,
  TReturn extends DagRegisterResult<
    Record<string, AnyTaskHandle>
  > = DagRegisterResult<THandles>,
>(
  context: DurableContext<TLogger>,
  name: string,
  // The second call signature keeps the constraint from contextually typing a
  // returned object literal, so an invalid return fails at the call site.
  register: ((dagCtx: DagContext<TLogger>) => TReturn) &
    ((dagCtx: DagContext<TLogger>) => unknown),
  _config?: DagConfig,
): DurablePromise<DagResult<DagRegisterHandles<TReturn>>> {
  const childPromise = context.runInChildContext(
    name,
    async (childContext) => {
      const internalChild =
        childContext as unknown as InternalDurableContext<TLogger>;
      // biome-ignore lint/style/noNonNullAssertion: runInChildContext sets the child step prefix to its entity ID.
      const dagId = internalChild._getStepPrefix()!;
      const dagContext = new DagContextImpl(internalChild, dagId);
      try {
        const result = register(dagContext);
        if (isThenable(result)) {
          await result;
        }
      } finally {
        dagContext.close();
      }

      dagContext.validate();
      throw new DagNotImplementedError();
    },
    {
      subType: OperationSubType.DAG,
      errorMapper: mapDagError,
    },
  );

  return childPromise as unknown as DurablePromise<
    DagResult<DagRegisterHandles<TReturn>>
  >;
}
