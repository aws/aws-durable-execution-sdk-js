import {
  type DurableContext,
  DurablePromise,
  type DurableLogger,
} from "../../types";
import {
  type DurableOperationError,
  PromiseCombinatorError,
} from "../../errors/durable-error/durable-error";
import {
  defaultSerdes,
  type AnySerdes,
  type SerdesContext,
} from "../../utils/serdes/serdes";
import { NonDeterministicExecutionError } from "../../errors/non-deterministic-error/non-deterministic-error";

export const createPromiseHandler = <Logger extends DurableLogger>(
  runInChildContextSkippingDepth: DurableContext<Logger>["runInChildContext"],
  terminateForNonDeterminism: (
    error: NonDeterministicExecutionError,
  ) => Promise<never>,
  getDefaultSerdes: () => AnySerdes,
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

  // A race/any checkpoint written by this version holds the winner index under
  // this key. The key also tells it apart from a checkpoint written by an
  // older SDK, which holds the winner's value itself.
  const winnerIndexMarker = "__durablePromiseCombinatorWinnerIndex";

  // all/allSettled never use the stored value: replay re-awaits the members.
  // A checkpoint from an older SDK may hold any payload the context's default
  // serdes produced (ciphertext, for example), so the payload is not parsed.
  const completionSerdes: AnySerdes = {
    serialize: defaultSerdes.serialize,
    deserialize: async () => true,
  };
  const completionOptions = { errorMapper, serdes: completionSerdes };

  // race/any read the new winner-index object with JSON. Any other payload was
  // written by an older SDK through the context's default serdes, so it is
  // read back through that serdes.
  const winnerSerdes: AnySerdes = {
    serialize: defaultSerdes.serialize,
    deserialize: async (data: string | undefined, context: SerdesContext) => {
      if (data !== undefined) {
        try {
          const parsed: unknown = JSON.parse(data);
          if (
            typeof parsed === "object" &&
            parsed !== null &&
            winnerIndexMarker in parsed
          ) {
            return parsed;
          }
        } catch {
          // Not JSON: an older checkpoint from a custom default serdes.
        }
      }
      return await getDefaultSerdes().deserialize(data, context);
    },
  };
  const winnerOptions = { errorMapper, serdes: winnerSerdes };

  const resolveWinner = async <T>(
    stored: unknown,
    promises: DurablePromise<T>[],
  ): Promise<T> => {
    if (
      typeof stored === "object" &&
      stored !== null &&
      winnerIndexMarker in stored
    ) {
      const index = (stored as Record<string, unknown>)[winnerIndexMarker];
      if (
        typeof index !== "number" ||
        !Number.isInteger(index) ||
        index < 0 ||
        index >= promises.length
      ) {
        // The promise never settles, so user code cannot catch this.
        return await terminateForNonDeterminism(
          new NonDeterministicExecutionError(
            `Non-deterministic execution detected: promise combinator winner index ${String(index)} is not a member of this run.`,
          ),
        );
      }
      // biome-ignore lint/style/noNonNullAssertion: bounds checked above.
      return await promises[index]!;
    }
    // A checkpoint written by an older SDK holds the winner's value, already
    // read through the context's default serdes.
    return stored as T;
  };

  const all = <T>(
    nameOrPromises: string | undefined | DurablePromise<T>[],
    maybePromises?: DurablePromise<T>[],
  ): DurablePromise<T[]> => {
    const { name, promises } = parseParams(nameOrPromises, maybePromises);
    // Read a one-shot iterable (generator, Map.values()) once, so the child
    // function and the returned promise see the same members.
    const members = Array.from(promises);

    // Claim the operation ID now, like step/wait/runInChildContext, so the
    // combinator can be nested or awaited from a child context later.
    const completed = runInChildContextSkippingDepth(
      name,
      async () => {
        await Promise.all(members);
        return true;
      },
      completionOptions,
    );

    return new DurablePromise(async () => {
      await completed;
      return await Promise.all(members);
    });
  };

  const allSettled = <T>(
    nameOrPromises: string | undefined | DurablePromise<T>[],
    maybePromises?: DurablePromise<T>[],
  ): DurablePromise<PromiseSettledResult<T>[]> => {
    const { name, promises } = parseParams(nameOrPromises, maybePromises);
    // Read a one-shot iterable (generator, Map.values()) once, so the child
    // function and the returned promise see the same members.
    const members = Array.from(promises);

    const completed = runInChildContextSkippingDepth(
      name,
      async () => {
        await Promise.allSettled(members);
        return true;
      },
      completionOptions,
    );

    return new DurablePromise(async () => {
      await completed;
      return await Promise.allSettled(members);
    });
  };

  const any = <T>(
    nameOrPromises: string | undefined | DurablePromise<T>[],
    maybePromises?: DurablePromise<T>[],
  ): DurablePromise<T> => {
    const { name, promises } = parseParams(nameOrPromises, maybePromises);
    // Array.from fills holes and keeps one entry per member, so the winner
    // index always points at the same member.
    const members = Array.from(promises);

    const storedWinner = runInChildContextSkippingDepth(
      name,
      async () => ({
        [winnerIndexMarker]: await Promise.any(
          members.map((promise, index) =>
            Promise.resolve(promise).then(() => index),
          ),
        ),
      }),
      winnerOptions,
    );

    return new DurablePromise(
      async () => await resolveWinner(await storedWinner, members),
    );
  };

  const race = <T>(
    nameOrPromises: string | undefined | DurablePromise<T>[],
    maybePromises?: DurablePromise<T>[],
  ): DurablePromise<T> => {
    const { name, promises } = parseParams(nameOrPromises, maybePromises);
    // Array.from fills holes and keeps one entry per member, so the winner
    // index always points at the same member.
    const members = Array.from(promises);

    const storedWinner = runInChildContextSkippingDepth(
      name,
      async () => ({
        [winnerIndexMarker]: await Promise.race(
          members.map((promise, index) =>
            Promise.resolve(promise).then(() => index),
          ),
        ),
      }),
      winnerOptions,
    );

    return new DurablePromise(
      async () => await resolveWinner(await storedWinner, members),
    );
  };

  return {
    all,
    allSettled,
    any,
    race,
  };
};
