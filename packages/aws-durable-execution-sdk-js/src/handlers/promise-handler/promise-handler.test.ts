import { vi, describe, it, expect, beforeEach, type Mock } from "vitest";
import { createPromiseHandler } from "./promise-handler";
import { DurablePromise } from "../../types/durable-promise";

describe("Promise Handler", () => {
  let mockRunInChildContext: Mock;
  let promiseHandler: ReturnType<typeof createPromiseHandler>;

  beforeEach(() => {
    mockRunInChildContext = vi.fn();
    promiseHandler = createPromiseHandler(mockRunInChildContext);
  });

  describe("type constraints", () => {
    it("should only accept DurablePromise arrays", () => {
      // This test verifies at compile time that only DurablePromise is accepted
      const durablePromises = [
        new DurablePromise(() => Promise.resolve(1)),
        new DurablePromise(() => Promise.resolve(2)),
      ];

      // These should compile without errors
      expect(() => promiseHandler.all(durablePromises)).not.toThrow();
      expect(() => promiseHandler.allSettled(durablePromises)).not.toThrow();
      expect(() => promiseHandler.any(durablePromises)).not.toThrow();
      expect(() => promiseHandler.race(durablePromises)).not.toThrow();

      // Regular Promise arrays would cause TypeScript compilation errors
      // const regularPromises = [Promise.resolve(1), Promise.resolve(2)];
      // promiseHandler.all(regularPromises); // ❌ Would not compile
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

  describe("error deserialization", () => {
    it("should use custom serdes for allSettled to preserve Error objects", async () => {
      const promises = [
        new DurablePromise(() => new DurablePromise(() => Promise.resolve(1))),
        new DurablePromise(
          () => new DurablePromise(() => Promise.reject(new Error("test"))),
        ),
      ];
      mockRunInChildContext.mockImplementation(async (name, fn, config) => {
        // Simulate serialization/deserialization cycle
        const result = await fn();
        const serialized = await config.serdes.serialize(result, {
          entityId: "test",
          durableExecutionArn: "arn",
        });
        return await config.serdes.deserialize(serialized, {
          entityId: "test",
          durableExecutionArn: "arn",
        });
      });

      const result = await promiseHandler.allSettled(promises);

      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({ status: "fulfilled", value: 1 });
      expect(result[1].status).toBe("rejected");
      expect((result[1] as PromiseRejectedResult).reason).toBeInstanceOf(Error);
      expect((result[1] as PromiseRejectedResult).reason.message).toBe("test");
    });

    it("should use real errorAwareSerdes for allSettled", async () => {
      const promises = [
        new DurablePromise(() => new DurablePromise(() => Promise.resolve(1))),
        new DurablePromise(
          () => new DurablePromise(() => Promise.reject(new Error("test"))),
        ),
      ];

      // Spy on runInChildContext to capture the actual serdes and use it
      mockRunInChildContext.mockImplementation(async (name, fn, config) => {
        const result = await fn();

        // Actually call the real serdes methods to test them
        if (config?.serdes) {
          const serialized = await config.serdes.serialize(result, {
            entityId: "test",
            durableExecutionArn: "arn",
          });
          expect(serialized).toBeDefined();
          expect(typeof serialized).toBe("string");

          const deserialized = await config.serdes.deserialize(serialized, {
            entityId: "test",
            durableExecutionArn: "arn",
          });
          return deserialized;
        }
        return result;
      });

      const result = await promiseHandler.allSettled(promises);

      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({ status: "fulfilled", value: 1 });
      expect(result[1].status).toBe("rejected");
      expect((result[1] as PromiseRejectedResult).reason).toBeInstanceOf(Error);
      expect((result[1] as PromiseRejectedResult).reason.message).toBe("test");
    });

    it("should preserve Error properties during serialization cycle", async () => {
      const customError = new TypeError("Custom type error");
      customError.stack = "Custom stack trace";

      const promises = [
        new DurablePromise(() => Promise.resolve(1)),
        new DurablePromise(() => Promise.reject(customError)),
      ];
      mockRunInChildContext.mockImplementation(async (name, fn, config) => {
        const result = await fn();
        const serialized = await config.serdes.serialize(result, {
          entityId: "test",
          durableExecutionArn: "arn",
        });
        return await config.serdes.deserialize(serialized, {
          entityId: "test",
          durableExecutionArn: "arn",
        });
      });

      const result = await promiseHandler.allSettled(promises);

      const rejectedResult = result[1] as PromiseRejectedResult;
      expect(rejectedResult.reason).toBeInstanceOf(Error);
      expect(rejectedResult.reason.name).toBe("TypeError");
      expect(rejectedResult.reason.message).toBe("Custom type error");
      expect(rejectedResult.reason.stack).toBe("Custom stack trace");
    });

    it("should handle undefined values in errorAwareSerdes", async () => {
      mockRunInChildContext.mockImplementation(async (name, fn, config) => {
        // Test the serdes with undefined values
        if (config?.serdes) {
          // Test serialize with undefined
          const serializedUndefined = await config.serdes.serialize(undefined, {
            entityId: "test",
            durableExecutionArn: "arn",
          });
          expect(serializedUndefined).toBeUndefined();

          // Test deserialize with undefined
          const deserializedUndefined = await config.serdes.deserialize(
            undefined,
            { entityId: "test", durableExecutionArn: "arn" },
          );
          expect(deserializedUndefined).toBeUndefined();
        }

        return await fn();
      });

      await promiseHandler.allSettled([
        new DurablePromise(() => Promise.resolve(1)),
      ]);
    });

    it("should handle errors without name property", async () => {
      const promises = [
        new DurablePromise(() => Promise.resolve(1)),
        new DurablePromise(() => Promise.reject(new Error("test"))),
      ];
      mockRunInChildContext.mockImplementation(async (name, fn, config) => {
        const result = await fn();
        // Manually create a result with an error that has no name property
        const modifiedResult = [
          result[0],
          {
            status: "rejected",
            reason: {
              message: "error without name",
              stack: "some stack",
              // Note: no 'name' property
            },
          },
        ];
        const serialized = await config.serdes.serialize(modifiedResult, {
          entityId: "test",
          durableExecutionArn: "arn",
        });
        return await config.serdes.deserialize(serialized, {
          entityId: "test",
          durableExecutionArn: "arn",
        });
      });

      const result = await promiseHandler.allSettled(promises);

      expect(result).toHaveLength(2);
      expect(result[1].status).toBe("rejected");
      expect((result[1] as PromiseRejectedResult).reason).toBeInstanceOf(Error);
      expect((result[1] as PromiseRejectedResult).reason.name).toBe("Error"); // Should default to "Error"
      expect((result[1] as PromiseRejectedResult).reason.message).toBe(
        "error without name",
      );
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
      const expectedResult = [
        { status: "fulfilled", value: 1 },
        { status: "fulfilled", value: 2 },
      ];
      mockRunInChildContext.mockResolvedValue(expectedResult);

      await promiseHandler.allSettled(promises);

      expect(mockRunInChildContext).toHaveBeenCalledWith(
        undefined,
        expect.any(Function),
        expect.objectContaining({
          serdes: expect.any(Object),
          errorMapper: expect.any(Function),
        }),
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
        expect.objectContaining({
          serdes: expect.any(Object),
          errorMapper: expect.any(Function),
        }),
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
      expect(result).toBe(1); // Promise.any returns the first resolved value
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
      expect(result).toBe(1); // Promise.any returns the first resolved value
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
      expect(result).toBe(1); // Promise.race returns the first resolved value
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
      expect(result).toBe(1); // Promise.race returns the first resolved value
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
