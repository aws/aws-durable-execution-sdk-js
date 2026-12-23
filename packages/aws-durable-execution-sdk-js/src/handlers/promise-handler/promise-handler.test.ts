import { vi, describe, it, expect, beforeEach, type Mock } from "vitest";
import { createPromiseHandler } from "./promise-handler";
import { DurablePromise } from "../../types/durable-promise";
import { defaultSerdes, type AnySerdes } from "../../utils/serdes/serdes";
import { NonDeterministicExecutionError } from "../../errors/non-deterministic-error/non-deterministic-error";

class Money {
  constructor(readonly cents: number) {}

  format(): string {
    return `$${(this.cents / 100).toFixed(2)}`;
  }
}

describe("Promise Handler", () => {
  let mockRunInChildContext: Mock;
  let mockTerminate: Mock;
  let promiseHandler: ReturnType<typeof createPromiseHandler>;
  let defaultSerdesForContext: AnySerdes;

  beforeEach(() => {
    mockRunInChildContext = vi.fn();
    mockTerminate = vi.fn(() => new Promise<never>(() => {}));
    defaultSerdesForContext = defaultSerdes;
    promiseHandler = createPromiseHandler(
      mockRunInChildContext,
      mockTerminate,
      () => defaultSerdesForContext,
    );
  });

  describe("type constraints", () => {
    it("should only accept DurablePromise arrays", () => {
      const durablePromises = [
        new DurablePromise(() => Promise.resolve(1)),
        new DurablePromise(() => Promise.resolve(2)),
      ];

      expect(() => promiseHandler.all(durablePromises)).not.toThrow();
      expect(() => promiseHandler.allSettled(durablePromises)).not.toThrow();
      expect(() => promiseHandler.any(durablePromises)).not.toThrow();
      expect(() => promiseHandler.race(durablePromises)).not.toThrow();
    });
  });

  describe("operation ID claiming", () => {
    it("all claims its child context at call time", async () => {
      mockRunInChildContext.mockResolvedValue(true);
      const pending = promiseHandler.all([
        new DurablePromise(() => Promise.resolve(1)),
      ]);

      expect(mockRunInChildContext).toHaveBeenCalledTimes(1);
      await pending;
      expect(mockRunInChildContext).toHaveBeenCalledTimes(1);
    });

    it("allSettled claims its child context at call time", async () => {
      mockRunInChildContext.mockResolvedValue(true);
      const pending = promiseHandler.allSettled([
        new DurablePromise(() => Promise.resolve(1)),
      ]);

      expect(mockRunInChildContext).toHaveBeenCalledTimes(1);
      await pending;
      expect(mockRunInChildContext).toHaveBeenCalledTimes(1);
    });

    it("any claims its child context at call time", async () => {
      mockRunInChildContext.mockResolvedValue(0);
      const pending = promiseHandler.any([
        new DurablePromise(() => Promise.resolve(1)),
      ]);

      expect(mockRunInChildContext).toHaveBeenCalledTimes(1);
      await pending;
      expect(mockRunInChildContext).toHaveBeenCalledTimes(1);
    });

    it("race claims its child context at call time", async () => {
      mockRunInChildContext.mockResolvedValue(0);
      const pending = promiseHandler.race([
        new DurablePromise(() => Promise.resolve(1)),
      ]);

      expect(mockRunInChildContext).toHaveBeenCalledTimes(1);
      await pending;
      expect(mockRunInChildContext).toHaveBeenCalledTimes(1);
    });
  });

  describe("member value preservation", () => {
    it("all checkpoints only a completion marker and returns each member's own value", async () => {
      let checkpointed: unknown;
      mockRunInChildContext.mockImplementation(async (name, fn) => {
        checkpointed = await fn();
        return JSON.parse(JSON.stringify(checkpointed));
      });
      const first = new Money(100);
      const second = new Money(200);

      const result = await promiseHandler.all([
        new DurablePromise(() => Promise.resolve(first)),
        new DurablePromise(() => Promise.resolve(second)),
      ]);

      expect(checkpointed).toBe(true);
      expect(result[0]).toBe(first);
      expect(result[1]).toBe(second);
      expect(result[0].format()).toBe("$1.00");
      expect(result[1].format()).toBe("$2.00");
    });

    it("allSettled checkpoints only a completion marker and returns each member's own value", async () => {
      let checkpointed: unknown;
      mockRunInChildContext.mockImplementation(async (name, fn) => {
        checkpointed = await fn();
        return JSON.parse(JSON.stringify(checkpointed));
      });
      const money = new Money(100);
      const failure = new Error("boom");

      const result = await promiseHandler.allSettled([
        new DurablePromise(() => Promise.resolve(money)),
        new DurablePromise(() => Promise.reject(failure)),
      ]);

      expect(checkpointed).toBe(true);
      expect(result[0]).toEqual({ status: "fulfilled", value: money });
      expect((result[0] as PromiseFulfilledResult<Money>).value).toBe(money);
      expect(result[1]).toEqual({ status: "rejected", reason: failure });
    });

    it("race checkpoints only the winner index and returns the winner's own value", async () => {
      let checkpointed: unknown;
      mockRunInChildContext.mockImplementation(async (name, fn) => {
        checkpointed = await fn();
        return JSON.parse(JSON.stringify(checkpointed));
      });
      const slow = new Money(200);
      const fast = new Money(100);

      const result = await promiseHandler.race<Money>([
        new DurablePromise(
          () =>
            new Promise<Money>((resolve) =>
              setTimeout(() => resolve(slow), 20),
            ),
        ),
        new DurablePromise(() => Promise.resolve(fast)),
      ]);

      expect(checkpointed).toEqual({
        __durablePromiseCombinatorWinnerIndex: 1,
      });
      expect(result).toBe(fast);
      expect(result.format()).toBe("$1.00");
    });

    it("any checkpoints only the winner index and returns the winner's own value", async () => {
      let checkpointed: unknown;
      mockRunInChildContext.mockImplementation(async (name, fn) => {
        checkpointed = await fn();
        return JSON.parse(JSON.stringify(checkpointed));
      });
      const winner = new Money(100);

      const result = await promiseHandler.any([
        new DurablePromise(() => Promise.reject(new Error("nope"))),
        new DurablePromise(() => Promise.resolve(winner)),
      ]);

      expect(checkpointed).toEqual({
        __durablePromiseCombinatorWinnerIndex: 1,
      });
      expect(result).toBe(winner);
      expect(result.format()).toBe("$1.00");
    });
  });

  describe("member list shapes", () => {
    it.each(["race", "any"] as const)(
      "%s treats a hole as an undefined member",
      async (combinator) => {
        mockRunInChildContext.mockImplementation(async (name, fn) =>
          JSON.parse(JSON.stringify(await fn())),
        );
        const members: DurablePromise<string>[] = [];
        members[1] = new DurablePromise(
          () => new Promise((resolve) => setTimeout(() => resolve("late"), 20)),
        );

        const result = await promiseHandler[combinator](members);

        expect(result).toBeUndefined();
      },
    );

    it("treats an explicit undefined member as a settled value", async () => {
      mockRunInChildContext.mockImplementation(async (name, fn) =>
        JSON.parse(JSON.stringify(await fn())),
      );
      const members = [
        undefined as unknown as DurablePromise<string>,
        new DurablePromise(
          () => new Promise((resolve) => setTimeout(() => resolve("late"), 20)),
        ),
      ];

      const result = await promiseHandler.race(members);

      expect(result).toBeUndefined();
    });
  });

  describe("all", () => {
    it("should call runInChildContext with Promise.all when no name provided", async () => {
      const promises = [
        new DurablePromise(() => Promise.resolve(1)),
        new DurablePromise(() => Promise.resolve(2)),
      ];
      mockRunInChildContext.mockImplementation(async (name, fn) => await fn());

      const result = await promiseHandler.all(promises);

      expect(mockRunInChildContext).toHaveBeenCalledWith(
        undefined,
        expect.any(Function),
        expect.objectContaining({ errorMapper: expect.any(Function) }),
      );
      expect(result).toEqual([1, 2]);
    });

    it("should call runInChildContext with name when name provided", async () => {
      const promises = [
        new DurablePromise(() => Promise.resolve(1)),
        new DurablePromise(() => Promise.resolve(2)),
      ];
      mockRunInChildContext.mockImplementation(async (name, fn) => await fn());

      const result = await promiseHandler.all("test-all", promises);

      expect(mockRunInChildContext).toHaveBeenCalledWith(
        "test-all",
        expect.any(Function),
        expect.objectContaining({ errorMapper: expect.any(Function) }),
      );
      expect(result).toEqual([1, 2]);
    });

    it("should handle rejections correctly (fail fast)", async () => {
      const promises = [
        new DurablePromise(() => Promise.resolve(1)),
        new DurablePromise(() => Promise.reject(new Error("test error"))),
      ];
      mockRunInChildContext.mockImplementation(async (_, fn) => await fn());

      await expect(promiseHandler.all(promises)).rejects.toThrow("test error");
    });
  });

  describe("allSettled", () => {
    it("should call runInChildContext with Promise.allSettled when no name provided", async () => {
      const promises = [
        new DurablePromise(() => Promise.resolve(1)),
        new DurablePromise(() => Promise.resolve(2)),
      ];
      mockRunInChildContext.mockImplementation(async (name, fn) => await fn());

      await promiseHandler.allSettled(promises);

      expect(mockRunInChildContext).toHaveBeenCalledWith(
        undefined,
        expect.any(Function),
        expect.objectContaining({ errorMapper: expect.any(Function) }),
      );
    });

    it("should call runInChildContext with name when name provided", async () => {
      const promises = [
        new DurablePromise(() => Promise.resolve(1)),
        new DurablePromise(() => Promise.resolve(2)),
      ];
      mockRunInChildContext.mockImplementation(async (name, fn) => await fn());

      const result = await promiseHandler.allSettled(
        "test-allSettled",
        promises,
      );

      expect(mockRunInChildContext).toHaveBeenCalledWith(
        "test-allSettled",
        expect.any(Function),
        expect.objectContaining({ errorMapper: expect.any(Function) }),
      );
      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({ status: "fulfilled", value: 1 });
      expect(result[1]).toEqual({ status: "fulfilled", value: 2 });
    });

    it("should handle rejections without throwing", async () => {
      const promises = [
        new DurablePromise(() => Promise.resolve(1)),
        new DurablePromise(() => Promise.reject(new Error("test error"))),
      ];
      mockRunInChildContext.mockImplementation(async (name, fn) => await fn());

      const result = await promiseHandler.allSettled(promises);

      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({ status: "fulfilled", value: 1 });
      expect(result[1]).toEqual({
        status: "rejected",
        reason: expect.any(Error),
      });
    });
  });

  describe("any", () => {
    it("should call runInChildContext with Promise.any when no name provided", async () => {
      const promises = [
        new DurablePromise(() => Promise.resolve(1)),
        new DurablePromise(() => Promise.resolve(2)),
      ];
      mockRunInChildContext.mockImplementation(async (name, fn) => await fn());

      const result = await promiseHandler.any(promises);

      expect(mockRunInChildContext).toHaveBeenCalledWith(
        undefined,
        expect.any(Function),
        expect.objectContaining({ errorMapper: expect.any(Function) }),
      );
      expect(result).toBe(1);
    });

    it("should call runInChildContext with name when name provided", async () => {
      const promises = [
        new DurablePromise(() => Promise.resolve(1)),
        new DurablePromise(() => Promise.resolve(2)),
      ];
      mockRunInChildContext.mockImplementation(async (name, fn) => await fn());

      const result = await promiseHandler.any("test-any", promises);

      expect(mockRunInChildContext).toHaveBeenCalledWith(
        "test-any",
        expect.any(Function),
        expect.objectContaining({ errorMapper: expect.any(Function) }),
      );
      expect(result).toBe(1);
    });

    it("should throw AggregateError when all promises reject", async () => {
      const promises = [
        new DurablePromise(() => Promise.reject(new Error("error1"))),
        new DurablePromise(() => Promise.reject(new Error("error2"))),
      ];
      mockRunInChildContext.mockImplementation(async (name, fn) => await fn());

      await expect(promiseHandler.any(promises)).rejects.toThrow(
        "All promises were rejected",
      );
    });

    it("should return first fulfilled value when some promises succeed", async () => {
      const promises = [
        new DurablePromise(() => Promise.reject(new Error("error"))),
        new DurablePromise(() => Promise.resolve("success")),
      ];
      mockRunInChildContext.mockImplementation(async (name, fn) => await fn());

      const result = await promiseHandler.any(promises);
      expect(result).toBe("success");
    });
  });

  describe("checkpoint compatibility", () => {
    it.each([
      ["negative", -1],
      ["fractional", 0.5],
      ["not a number", "0"],
      ["outside the member list", 5],
    ])(
      "a %s winner index terminates and leaves the combinator pending",
      async (_label, index) => {
        mockRunInChildContext.mockResolvedValue({
          __durablePromiseCombinatorWinnerIndex: index,
        });

        for (const combinator of ["race", "any"] as const) {
          const pending = promiseHandler[combinator]([
            new DurablePromise(() => Promise.resolve("a")),
          ]);
          const outcome = await Promise.race([
            pending.then(
              () => "settled",
              () => "settled",
            ),
            new Promise((resolve) => setTimeout(() => resolve("pending"), 10)),
          ]);

          expect(outcome).toBe("pending");
          expect(mockTerminate).toHaveBeenCalledWith(
            expect.any(NonDeterministicExecutionError),
          );
        }
      },
    );

    it("returns a winner value checkpoint written by an older SDK", async () => {
      mockRunInChildContext.mockResolvedValue("fast");

      const result = await promiseHandler.race([
        new DurablePromise(() => Promise.resolve("slow")),
      ]);

      expect(result).toBe("fast");
    });
  });

  describe("checkpoints written under a custom default serdes", () => {
    const serdesContext = { entityId: "id", durableExecutionArn: "arn" };
    // Stands in for an encrypting serdes: the stored payload is not JSON.
    const encrypting: AnySerdes = {
      serialize: async (value) => `enc:${JSON.stringify(value)}`,
      deserialize: async (data) =>
        data === undefined ? undefined : JSON.parse(data.slice(4)),
    };
    // Same envelope shape as createFileSystemSerdes.
    const envelope: AnySerdes = {
      serialize: async (value) =>
        JSON.stringify({ data: JSON.stringify(value) }),
      deserialize: async (data) =>
        data === undefined ? undefined : JSON.parse(JSON.parse(data).data),
    };

    const capturedSerdes = async (
      run: () => Promise<unknown>,
    ): Promise<AnySerdes> => {
      mockRunInChildContext.mockImplementation(async () => 0);
      await run();
      return mockRunInChildContext.mock.calls[0][2].serdes;
    };

    it("all and allSettled ignore a payload that is not JSON", async () => {
      for (const combinator of ["all", "allSettled"] as const) {
        mockRunInChildContext.mockReset();
        const serdes = await capturedSerdes(
          async () =>
            await promiseHandler[combinator]([
              new DurablePromise(() => Promise.resolve(1)),
            ]),
        );
        await expect(
          serdes.deserialize("enc:[1]", serdesContext),
        ).resolves.toBe(true);
      }
    });

    it("race and any read an old payload through the context's default serdes", async () => {
      defaultSerdesForContext = encrypting;
      for (const combinator of ["race", "any"] as const) {
        mockRunInChildContext.mockReset();
        const serdes = await capturedSerdes(
          async () =>
            await promiseHandler[combinator]([
              new DurablePromise(() => Promise.resolve(1)),
            ]),
        );
        await expect(
          serdes.deserialize('enc:"fast result"', serdesContext),
        ).resolves.toBe("fast result");
      }
    });

    it("race returns the winner value from a file-system style envelope", async () => {
      defaultSerdesForContext = envelope;
      const serdes = await capturedSerdes(
        async () =>
          await promiseHandler.race([
            new DurablePromise(() => Promise.resolve(1)),
          ]),
      );
      const stored = await envelope.serialize("fast result", serdesContext);
      await expect(serdes.deserialize(stored, serdesContext)).resolves.toBe(
        "fast result",
      );
    });

    it("race still reads the new winner-index object with JSON", async () => {
      defaultSerdesForContext = encrypting;
      const serdes = await capturedSerdes(
        async () =>
          await promiseHandler.race([
            new DurablePromise(() => Promise.resolve(1)),
          ]),
      );
      await expect(
        serdes.deserialize(
          '{"__durablePromiseCombinatorWinnerIndex":1}',
          serdesContext,
        ),
      ).resolves.toEqual({ __durablePromiseCombinatorWinnerIndex: 1 });
    });
  });

  describe("one-shot member iterables", () => {
    const runChild = () =>
      mockRunInChildContext.mockImplementation(async (_name, fn) => {
        await fn();
        return true;
      });
    const durable = (value: number) =>
      new DurablePromise(() => Promise.resolve(value));

    it("all returns every member of a generator on the first run", async () => {
      runChild();
      function* members() {
        yield durable(1);
        yield durable(2);
      }
      const result = await promiseHandler.all(
        members() as unknown as DurablePromise<number>[],
      );
      expect(result).toEqual([1, 2]);
    });

    it("allSettled returns every member of Map.values() on the first run", async () => {
      runChild();
      const map = new Map([
        ["a", durable(1)],
        ["b", durable(2)],
      ]);
      const result = await promiseHandler.allSettled(
        map.values() as unknown as DurablePromise<number>[],
      );
      expect(result).toEqual([
        { status: "fulfilled", value: 1 },
        { status: "fulfilled", value: 2 },
      ]);
    });
  });

  describe("race", () => {
    it("should call runInChildContext with Promise.race when no name provided", async () => {
      const promises = [
        new DurablePromise(() => Promise.resolve(1)),
        new DurablePromise(() => Promise.resolve(2)),
      ];
      mockRunInChildContext.mockImplementation(async (name, fn) => await fn());

      const result = await promiseHandler.race(promises);

      expect(mockRunInChildContext).toHaveBeenCalledWith(
        undefined,
        expect.any(Function),
        expect.objectContaining({ errorMapper: expect.any(Function) }),
      );
      expect(result).toBe(1);
    });

    it("should call runInChildContext with name when name provided", async () => {
      const promises = [
        new DurablePromise(() => Promise.resolve(1)),
        new DurablePromise(() => Promise.resolve(2)),
      ];
      mockRunInChildContext.mockImplementation(async (name, fn) => await fn());

      const result = await promiseHandler.race("test-race", promises);

      expect(mockRunInChildContext).toHaveBeenCalledWith(
        "test-race",
        expect.any(Function),
        expect.objectContaining({ errorMapper: expect.any(Function) }),
      );
      expect(result).toBe(1);
    });

    it("should throw error when fastest promise rejects", async () => {
      const promises = [
        new DurablePromise(() => Promise.reject(new Error("fast error"))),
        new DurablePromise(
          () =>
            new Promise((resolve) =>
              setTimeout(() => resolve("slow success"), 100),
            ),
        ),
      ];
      mockRunInChildContext.mockImplementation(async (name, fn) => await fn());

      await expect(promiseHandler.race(promises)).rejects.toThrow("fast error");
    });

    it("should return value when fastest promise resolves", async () => {
      const promises = [
        new DurablePromise(() => Promise.resolve("fast success")),
        new DurablePromise(
          () =>
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error("slow error")), 100),
            ),
        ),
      ];
      mockRunInChildContext.mockImplementation(async (name, fn) => await fn());

      const result = await promiseHandler.race(promises);
      expect(result).toBe("fast success");
    });
  });
});
