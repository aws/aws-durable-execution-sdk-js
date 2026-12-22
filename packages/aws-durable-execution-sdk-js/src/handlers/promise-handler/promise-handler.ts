import {
  type DurableContext,
  DurablePromise,
  type DurableLogger,
} from "../../types";
import {
  type DurableOperationError,
  PromiseCombinatorError,
} from "../../errors/durable-error/durable-error";

export const createPromiseHandler = <Logger extends DurableLogger>(
  runInChildContextSkippingDepth: DurableContext<Logger>["runInChildContext"],
): {
  all: <T>(
    nameOrPromises: string | undefined | DurablePromise<T>[],
    maybePromises?: DurablePromise<T>[],
  ) => DurablePromise<T[]>;
  allSettled: <T>(
    nameOrPromises: string | undefined | DurablePromise<T>[],
    maybePromises?: DurablePromise<T>[],
  ) => DurablePromise<PromiseSettledResult<T>[]>;
  any: <T>(
    nameOrPromises: string | undefined | DurablePromise<T>[],
    maybePromises?: DurablePromise<T>[],
  ) => DurablePromise<T>;
  race: <T>(
    nameOrPromises: string | undefined | DurablePromise<T>[],
    maybePromises?: DurablePromise<T>[],
  ) => DurablePromise<T>;
} => {
  const parseParams = <T>(
    nameOrPromises: string | undefined | DurablePromise<T>[],
    maybePromises?: DurablePromise<T>[],
  ): { name: string | undefined; promises: DurablePromise<T>[] } => {
    if (typeof nameOrPromises === "string" || nameOrPromises === undefined) {
      // biome-ignore lint/style/noNonNullAssertion: the (name, promises) overload requires the promises.
      return { name: nameOrPromises, promises: maybePromises! };
    }
    return { name: undefined, promises: nameOrPromises };
  };

  const errorMapper = (error: DurableOperationError): DurableOperationError =>
    new PromiseCombinatorError(error.message, error);

  // The member operations belong to the enclosing context and replay through
  // their own checkpoints, so the combinator only persists its coordination
  // outcome: a completion marker for all/allSettled, the winner index for
  // race/any. Re-encoding member values here would drop the prototypes their
  // own serdes restored (class instances, BatchResult). A combinator also has
  // no children of its own, so it runs through the internal path that keeps
  // childOperationsDepth from preserving it.
  const combinatorOptions = { errorMapper };

  const all = <T>(
    nameOrPromises: string | undefined | DurablePromise<T>[],
    maybePromises?: DurablePromise<T>[],
  ): DurablePromise<T[]> => {
    const { name, promises } = parseParams(nameOrPromises, maybePromises);

    // Claim the operation ID now, like step/wait/runInChildContext, so the
    // combinator can be nested or awaited from a child context later.
    const completed = runInChildContextSkippingDepth(
      name,
      async () => {
        await Promise.all(promises);
        return true;
      },
      combinatorOptions,
    );

    return new DurablePromise(async () => {
      await completed;
      return await Promise.all(promises);
    });
  };

  const allSettled = <T>(
    nameOrPromises: string | undefined | DurablePromise<T>[],
    maybePromises?: DurablePromise<T>[],
  ): DurablePromise<PromiseSettledResult<T>[]> => {
    const { name, promises } = parseParams(nameOrPromises, maybePromises);

    const completed = runInChildContextSkippingDepth(
      name,
      async () => {
        await Promise.allSettled(promises);
        return true;
      },
      combinatorOptions,
    );

    return new DurablePromise(async () => {
      await completed;
      return await Promise.allSettled(promises);
    });
  };

  const any = <T>(
    nameOrPromises: string | undefined | DurablePromise<T>[],
    maybePromises?: DurablePromise<T>[],
  ): DurablePromise<T> => {
    const { name, promises } = parseParams(nameOrPromises, maybePromises);

    const winnerIndex = runInChildContextSkippingDepth(
      name,
      async () =>
        await Promise.any(
          promises.map((promise, index) => promise.then(() => index)),
        ),
      combinatorOptions,
    );

    return new DurablePromise(async () => {
      // biome-ignore lint/style/noNonNullAssertion: the winner index always points at a member.
      return await promises[await winnerIndex]!;
    });
  };

  const race = <T>(
    nameOrPromises: string | undefined | DurablePromise<T>[],
    maybePromises?: DurablePromise<T>[],
  ): DurablePromise<T> => {
    const { name, promises } = parseParams(nameOrPromises, maybePromises);

    const winnerIndex = runInChildContextSkippingDepth(
      name,
      async () =>
        await Promise.race(
          promises.map((promise, index) => promise.then(() => index)),
        ),
      combinatorOptions,
    );

    return new DurablePromise(async () => {
      // biome-ignore lint/style/noNonNullAssertion: the winner index always points at a member.
      return await promises[await winnerIndex]!;
    });
  };

  return {
    all,
    allSettled,
    any,
    race,
  };
};
