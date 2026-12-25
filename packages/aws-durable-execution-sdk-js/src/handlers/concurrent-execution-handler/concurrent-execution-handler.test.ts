import {
  vi,
  describe,
  it,
  expect,
  beforeEach,
  type Mocked,
  type MockedFunction,
} from "vitest";
import {
  createConcurrentExecutionHandler,
  ConcurrencyController,
} from "./concurrent-execution-handler";
import {
  ExecutionContext,
  DurableContext,
  BatchItemStatus,
  DurableLogger,
  DurablePromise,
  completeBatch,
  continueBatch,
  CompletionOutcome,
  ConcurrentExecutor,
} from "../../types";
import { MockBatchResult } from "../../testing/mock-batch-result";
import {
  ChildContextError,
  BatchCompletionError,
} from "../../errors/durable-error/durable-error";

describe("Concurrent Execution Handler", () => {
  let mockExecutionContext: Mocked<ExecutionContext>;
  let mockRunInChildContext: MockedFunction<
    DurableContext<DurableLogger>["runInChildContext"]
  >;
  let concurrentExecutionHandler: ReturnType<
    typeof createConcurrentExecutionHandler
  >;

  beforeEach(() => {
    mockExecutionContext = {} as Mocked<ExecutionContext>;
    mockRunInChildContext = vi.fn() as typeof mockRunInChildContext;
    concurrentExecutionHandler = createConcurrentExecutionHandler(
      mockExecutionContext,
      mockRunInChildContext,
    );
  });

  describe("BatchResult restoration", () => {
    it("should automatically restore BatchResult methods when result comes from deserialized data", async () => {
      const items = [{ id: "item-0", data: "test", index: 0 }];
      const executor = vi.fn().mockResolvedValue("result");

      // Simulate deserialized BatchResult data (plain object without methods)
      const deserializedBatchResultData = {
        all: [
          { index: 0, result: "result", status: BatchItemStatus.SUCCEEDED },
        ],
        completionReason: "ALL_COMPLETED",
      };

      // Mock runInChildContext to return the deserialized data
      mockRunInChildContext.mockResolvedValue(deserializedBatchResultData);

      const result = await concurrentExecutionHandler(items, executor);

      // This test will fail if restoreBatchResult is not called
      expect(typeof result.getResults).toBe("function");
      expect(typeof result.getErrors).toBe("function");
      expect(typeof result.succeeded).toBe("function");
      expect(typeof result.failed).toBe("function");

      // Verify methods work correctly
      expect(result.getResults()).toEqual(["result"]);
      expect(result.successCount).toBe(1);
      expect(result.totalCount).toBe(1);
    });

    it("should return result as BatchResult when result is not a plain object with all array", async () => {
      const items = [{ id: "item-0", data: "test", index: 0 }];
      const executor = vi.fn().mockResolvedValue("result");

      // Mock runInChildContext to return a non-BatchResult object (covers line 307)
      const nonBatchResult = { someProperty: "value" };
      mockRunInChildContext.mockResolvedValue(nonBatchResult);

      const result = await concurrentExecutionHandler(items, executor);

      // Should return the result as-is, cast to BatchResult (line 307)
      expect(result).toBe(nonBatchResult);
    });
  });

  describe("validation", () => {
    it("should throw for non-array items", async () => {
      await expect(
        concurrentExecutionHandler("not-array" as any, vi.fn()),
      ).rejects.toThrow(
        new TypeError("Concurrent execution requires an array of items"),
      );
    });

    it("should throw for non-function executor", async () => {
      await expect(
        concurrentExecutionHandler([], "not-function" as any),
      ).rejects.toThrow(
        new TypeError("Concurrent execution requires an executor function"),
      );
    });

    it("should terminate execution for invalid maxConcurrency", async () => {
      const terminate = vi.fn();
      (mockExecutionContext as any).terminationManager = { terminate };

      // The returned promise never resolves (execution is terminated), so we
      // don't await it -- just assert the termination was requested.
      void concurrentExecutionHandler([], vi.fn(), { maxConcurrency: 0 });
      await Promise.resolve();

      expect(terminate).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: "CONFIG_VALIDATION_ERROR",
          message: expect.stringContaining("Invalid maxConcurrency: 0"),
        }),
      );

      terminate.mockClear();
      void concurrentExecutionHandler([], vi.fn(), { maxConcurrency: -1 });
      await Promise.resolve();

      expect(terminate).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: "CONFIG_VALIDATION_ERROR",
          message: expect.stringContaining("Invalid maxConcurrency: -1"),
        }),
      );
    });

    it("should terminate execution when shouldComplete is combined with threshold fields", async () => {
      const terminate = vi.fn();
      (mockExecutionContext as any).terminationManager = { terminate };

      // Cast bypasses the compile-time union to exercise the runtime guard.
      // The returned promise never resolves (execution is terminated), so we
      // don't await it — just assert the termination was requested.
      void concurrentExecutionHandler(
        [{ id: "item-0", data: "data1", index: 0 }],
        vi.fn<ConcurrentExecutor<string, unknown, DurableLogger>>(),
        {
          completionConfig: {
            minSuccessful: 1,
            shouldComplete: () => completeBatch(),
          },
        } as any,
      );

      // Let the async factory run its synchronous validation.
      await Promise.resolve();

      expect(terminate).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: "CONFIG_VALIDATION_ERROR",
          message: expect.stringMatching(/mutually exclusive/),
        }),
      );
    });
  });

  describe("parameter parsing", () => {
    it("should handle name parameter", async () => {
      const items = [{ id: "item-0", data: "data", index: 0 }];
      const executor = vi.fn();

      mockRunInChildContext.mockResolvedValue(
        new MockBatchResult([
          { index: 0, result: "success", status: BatchItemStatus.SUCCEEDED },
        ]) as any,
      );

      await concurrentExecutionHandler("test-name", items, executor);

      expect(mockRunInChildContext).toHaveBeenCalledWith(
        "test-name",
        expect.any(Function),
        { subType: undefined, serdes: expect.any(Object) },
      );
    });

    it("should handle undefined name", async () => {
      const items = [{ id: "item-0", data: "data", index: 0 }];
      const executor = vi.fn();

      mockRunInChildContext.mockResolvedValue(
        new MockBatchResult([
          { index: 0, result: "success", status: BatchItemStatus.SUCCEEDED },
        ]) as any,
      );

      await concurrentExecutionHandler(undefined, items, executor);

      expect(mockRunInChildContext).toHaveBeenCalledWith(
        undefined,
        expect.any(Function),
        { subType: undefined, serdes: expect.any(Object) },
      );
    });

    it("should handle config with subTypes", async () => {
      const items = [{ id: "item-0", data: "data", index: 0 }];
      const executor = vi.fn();
      const config = {
        topLevelSubType: "TOP_TYPE",
        iterationSubType: "ITER_TYPE",
      };

      mockRunInChildContext.mockResolvedValue(
        new MockBatchResult([
          { index: 0, result: "success", status: BatchItemStatus.SUCCEEDED },
        ]) as any,
      );

      await concurrentExecutionHandler(items, executor, config);

      expect(mockRunInChildContext).toHaveBeenCalledWith(
        undefined,
        expect.any(Function),
        { subType: "TOP_TYPE", serdes: expect.any(Object) },
      );
    });
  });

  describe("execution", () => {
    it.each([
      {
        name: "no config",
        nameParam: undefined,
        config: undefined,
        expectedSubType: undefined,
      },
      {
        name: "name parameter",
        nameParam: "empty-test",
        config: undefined,
        expectedSubType: undefined,
      },
      {
        name: "completion config",
        nameParam: undefined,
        config: {
          completionConfig: { minSuccessful: 0, toleratedFailureCount: 5 },
        },
        expectedSubType: undefined,
      },
      {
        name: "maxConcurrency config",
        nameParam: undefined,
        config: { maxConcurrency: 5 },
        expectedSubType: undefined,
      },
      {
        name: "all config options",
        nameParam: "comprehensive-empty",
        config: {
          maxConcurrency: 3,
          topLevelSubType: "TOP_LEVEL",
          iterationSubType: "ITERATION",
          completionConfig: {
            minSuccessful: 0,
            toleratedFailureCount: 2,
            toleratedFailurePercentage: 50,
          },
        },
        expectedSubType: "TOP_LEVEL",
      },
    ])(
      "should handle empty array with $name",
      async ({ nameParam, config, expectedSubType }) => {
        mockRunInChildContext.mockResolvedValue(new MockBatchResult([]) as any);

        const result = await concurrentExecutionHandler(
          nameParam,
          [],
          vi.fn(),
          config,
        );

        expect(result.all).toEqual([]);
        expect(result.successCount).toBe(0);
        expect(result.failureCount).toBe(0);
        expect(result.totalCount).toBe(0);
        expect(result.status).toBe("SUCCEEDED");

        expect(mockRunInChildContext).toHaveBeenCalledWith(
          nameParam,
          expect.any(Function),
          { subType: expectedSubType, serdes: expect.any(Object) },
        );
      },
    );

    it("should handle empty array and execute actual operation function", async () => {
      // Set up mock to actually execute the operation function
      let actualExecuteOperation: any;
      mockRunInChildContext.mockImplementation(
        (nameOrFn: any, fnOrConfig?: any, _maybeConfig?: any) => {
          let actualFn: any;
          if (typeof nameOrFn === "string" || nameOrFn === undefined) {
            actualFn = fnOrConfig;
          } else {
            actualFn = nameOrFn;
          }
          actualExecuteOperation = actualFn;
          return new DurablePromise(async () => {
            if (typeof actualFn === "function") {
              const mockDurableContext = {
                runInChildContext: vi.fn(),
                durableExecutionMode: "ExecutionMode",
                _stepPrefix: "test-step-prefix",
              } as any;

              return await actualFn(mockDurableContext);
            }
            return new MockBatchResult([]) as any;
          });
        },
      );

      const result = await concurrentExecutionHandler([], vi.fn());

      expect(actualExecuteOperation).toBeDefined();
      expect(result).toBeDefined();
      expect(result.all).toEqual([]);
      expect(result.successCount).toBe(0);
    });

    it("should return BatchResult with successful items", async () => {
      const items = [
        { id: "item-0", data: "data1", index: 0 },
        { id: "item-1", data: "data2", index: 1 },
      ];
      const executor = vi.fn();

      const mockResult = new MockBatchResult([
        { index: 0, result: "success1", status: BatchItemStatus.SUCCEEDED },
        { index: 1, result: "success2", status: BatchItemStatus.SUCCEEDED },
      ]);
      mockRunInChildContext.mockResolvedValue(mockResult as any);

      const result = await concurrentExecutionHandler(items, executor);

      expect(result.all[0]).toEqual({
        index: 0,
        result: "success1",
        status: BatchItemStatus.SUCCEEDED,
      });
      expect(result.all[1]).toEqual({
        index: 1,
        result: "success2",
        status: BatchItemStatus.SUCCEEDED,
      });
      expect(result.successCount).toBe(2);
      expect(result.status).toBe(BatchItemStatus.SUCCEEDED);
    });

    it("should return BatchResult with failures", async () => {
      const items = [
        { id: "item-0", data: "data1", index: 0 },
        { id: "item-1", data: "data2", index: 1 },
      ];
      const executor = vi.fn();

      const mockResult = new MockBatchResult([
        { index: 0, result: "success1", status: BatchItemStatus.SUCCEEDED },
        {
          index: 1,
          error: new ChildContextError("failure"),
          status: BatchItemStatus.FAILED,
        },
      ]);
      mockRunInChildContext.mockResolvedValue(mockResult as any);

      const result = await concurrentExecutionHandler(items, executor, {
        completionConfig: { toleratedFailureCount: 1 },
      });

      expect(result.successCount).toBe(1);
      expect(result.failureCount).toBe(1);
      expect(result.status).toBe(BatchItemStatus.FAILED);
    });

    it("should handle completion config with minSuccessful", async () => {
      const items = [
        { id: "item-0", data: "data1", index: 0 },
        { id: "item-1", data: "data2", index: 1 },
      ];
      const executor = vi.fn();

      const mockResult = new MockBatchResult([
        { index: 0, result: "success1", status: BatchItemStatus.SUCCEEDED },
        { index: 1, status: BatchItemStatus.STARTED },
      ]);
      mockRunInChildContext.mockResolvedValue(mockResult as any);

      const result = await concurrentExecutionHandler(items, executor, {
        completionConfig: { minSuccessful: 1 },
      });

      expect(result.successCount).toBe(1);
      expect(result.startedCount).toBe(1);
      expect(result.status).toBe(BatchItemStatus.SUCCEEDED); // Status is SUCCESS when no failures
    });

    it("should create ConcurrencyController and execute", async () => {
      const items = [{ id: "item-0", data: "data", index: 0 }];
      const executor = vi.fn().mockResolvedValue("result");

      // Mock to return a simple result that covers the executeOperation path
      mockRunInChildContext.mockResolvedValue(
        new MockBatchResult([
          { index: 0, result: "result", status: BatchItemStatus.SUCCEEDED },
        ]) as any,
      );

      const result = await concurrentExecutionHandler(items, executor);

      expect(result.successCount).toBe(1);
      expect(mockRunInChildContext).toHaveBeenCalledWith(
        undefined,
        expect.any(Function),
        { subType: undefined, serdes: expect.any(Object) },
      );
    });

    it("should handle empty items with ConcurrencyController", async () => {
      const items: any[] = [];
      const executor = vi.fn();

      mockRunInChildContext.mockResolvedValue(new MockBatchResult([]) as any);

      const result = await concurrentExecutionHandler(items, executor);

      expect(result.all).toEqual([]);
      expect(result.successCount).toBe(0);
    });

    it("should pass config to ConcurrencyController", async () => {
      const items = [{ id: "item-0", data: "data", index: 0 }];
      const executor = vi.fn().mockResolvedValue("result");
      const config = { maxConcurrency: 2 };

      mockRunInChildContext.mockResolvedValue(
        new MockBatchResult([
          { index: 0, result: "result", status: BatchItemStatus.SUCCEEDED },
        ]) as any,
      );

      await concurrentExecutionHandler(items, executor, config);

      expect(mockRunInChildContext).toHaveBeenCalled();
    });

    it("should handle iterationSubType in config", async () => {
      const items = [{ id: "item-0", data: "data", index: 0 }];
      const executor = vi.fn().mockResolvedValue("result");
      const config = { iterationSubType: "ITERATION_TYPE" };

      mockRunInChildContext.mockResolvedValue(
        new MockBatchResult([
          { index: 0, result: "result", status: BatchItemStatus.SUCCEEDED },
        ]) as any,
      );

      await concurrentExecutionHandler(items, executor, config);

      expect(mockRunInChildContext).toHaveBeenCalled();
    });

    it("should pass iterationSubType to runInChildContext when executing items", async () => {
      const items = [{ id: "item-0", data: "data", index: 0 }];
      const executor = vi.fn();
      const config = { iterationSubType: "CUSTOM_ITERATION_TYPE" };

      // Mock the executeOperation function to capture the actual execution
      let capturedExecuteOperation: any;
      mockRunInChildContext.mockImplementation(
        (nameOrFn: any, fnOrConfig?: any, _maybeConfig?: any) => {
          // Handle the overloaded signature
          if (typeof nameOrFn === "string" || nameOrFn === undefined) {
            capturedExecuteOperation = fnOrConfig;
          } else {
            capturedExecuteOperation = nameOrFn;
          }
          return new DurablePromise(() =>
            Promise.resolve(
              new MockBatchResult([
                {
                  index: 0,
                  result: "result",
                  status: BatchItemStatus.SUCCEEDED,
                },
              ]) as any,
            ),
          );
        },
      );

      await concurrentExecutionHandler(items, executor, config);

      // Verify the executeOperation was captured and can be called
      expect(capturedExecuteOperation).toBeDefined();
      expect(typeof capturedExecuteOperation).toBe("function");
    });

    it("should execute the actual ConcurrencyController path", async () => {
      const items = [{ id: "item-0", data: "data", index: 0 }];
      const executor = vi.fn().mockResolvedValue("test-result");
      const config = { iterationSubType: "TEST_ITERATION_TYPE" };

      // Create a real execution context that will execute the actual path
      let actualExecuteOperation: any;
      mockRunInChildContext.mockImplementation(
        (nameOrFn: any, fnOrConfig?: any, _maybeConfig?: any) => {
          // Handle the overloaded signature
          let actualFn: any;
          if (typeof nameOrFn === "string" || nameOrFn === undefined) {
            actualFn = fnOrConfig;
          } else {
            actualFn = nameOrFn;
          }
          actualExecuteOperation = actualFn;
          return new DurablePromise(async () => {
            // Execute the actual operation to cover the executeOperation function
            if (typeof actualFn === "function") {
              const mockDurableContext = {
                runInChildContext: vi.fn().mockResolvedValue("test-result"),
              } as any;

              return await actualFn(mockDurableContext);
            }
            return new MockBatchResult([]) as any;
          });
        },
      );

      const result = await concurrentExecutionHandler(items, executor, config);

      expect(actualExecuteOperation).toBeDefined();
      expect(result).toBeDefined();
    });

    it("should handle undefined config in executeOperation", async () => {
      const items = [{ id: "item-0", data: "data", index: 0 }];
      const executor = vi.fn().mockResolvedValue("test-result");

      // Test with undefined config to cover the config || {} branch
      let actualExecuteOperation: any;
      mockRunInChildContext.mockImplementation(
        (nameOrFn: any, fnOrConfig?: any, _maybeConfig?: any) => {
          // Handle the overloaded signature
          let actualFn: any;
          if (typeof nameOrFn === "string" || nameOrFn === undefined) {
            actualFn = fnOrConfig;
          } else {
            actualFn = nameOrFn;
          }
          actualExecuteOperation = actualFn;
          return new DurablePromise(async () => {
            if (typeof actualFn === "function") {
              const mockDurableContext = {
                runInChildContext: vi.fn().mockResolvedValue("test-result"),
              } as any;

              return await actualFn(mockDurableContext);
            }
            return new MockBatchResult([]) as any;
          });
        },
      );

      const result = await concurrentExecutionHandler(
        items,
        executor,
        undefined,
      );

      expect(actualExecuteOperation).toBeDefined();
      expect(result).toBeDefined();
    });
  });
});

describe("ConcurrencyController", () => {
  let controller: ConcurrencyController<DurableLogger>;
  let mockParentContext: Mocked<DurableContext<DurableLogger>>;

  beforeEach(() => {
    controller = new ConcurrencyController("test-operation");
    mockParentContext = {
      runInChildContext: vi.fn(),
    } as any;
  });

  describe("executeItems", () => {
    it("should execute all items successfully", async () => {
      const items = [
        { id: "item-0", data: "data1", index: 0 },
        { id: "item-1", data: "data2", index: 1 },
      ];
      const executor = vi
        .fn()
        .mockResolvedValueOnce("result1")
        .mockResolvedValueOnce("result2");

      mockParentContext.runInChildContext
        .mockResolvedValueOnce("result1")
        .mockResolvedValueOnce("result2");

      const result = await controller.executeItems(
        items,
        executor,
        mockParentContext,
        {},
      );

      expect(result.successCount).toBe(2);
      expect(result.failureCount).toBe(0);
      expect(result.all).toHaveLength(2);
      expect(result.completionReason).toBe("ALL_COMPLETED");
    });

    it("should handle failures", async () => {
      const items = [
        { id: "item-0", data: "data1", index: 0 },
        { id: "item-1", data: "data2", index: 1 },
      ];
      const executor = vi.fn();
      const error = new ChildContextError("test error");

      mockParentContext.runInChildContext
        .mockResolvedValueOnce("result1")
        .mockRejectedValueOnce(error);

      const result = await controller.executeItems(
        items,
        executor,
        mockParentContext,
        {},
      );

      expect(result.successCount).toBe(1);
      expect(result.failureCount).toBe(1);
      expect(result.failed()[0].error).toEqual(error);
    });

    it("should respect maxConcurrency", async () => {
      const items = [
        { id: "item-0", data: "data1", index: 0 },
        { id: "item-1", data: "data2", index: 1 },
        { id: "item-2", data: "data3", index: 2 },
      ];
      const executor = vi.fn();
      let activeCount = 0;
      let maxActive = 0;

      mockParentContext.runInChildContext.mockImplementation(() => {
        activeCount++;
        maxActive = Math.max(maxActive, activeCount);
        return new DurablePromise(
          () =>
            new Promise((resolve) => {
              setTimeout(() => {
                activeCount--;
                resolve("result");
              }, 10);
            }),
        );
      });

      await controller.executeItems(items, executor, mockParentContext, {
        maxConcurrency: 2,
      });

      expect(maxActive).toBe(2);
    });

    it("should stop early with minSuccessful", async () => {
      const items = [
        { id: "item-0", data: "data1", index: 0 },
        { id: "item-1", data: "data2", index: 1 },
        { id: "item-2", data: "data3", index: 2 },
      ];
      const executor = vi.fn();

      mockParentContext.runInChildContext
        .mockResolvedValueOnce("result1")
        .mockImplementation(
          () => new DurablePromise(() => new Promise(() => {})),
        ); // Never resolves

      const result = await controller.executeItems(
        items,
        executor,
        mockParentContext,
        {
          completionConfig: { minSuccessful: 1 },
        },
      );

      expect(result.successCount).toBe(1);
      expect(result.completionReason).toBe("MIN_SUCCESSFUL_REACHED");
      expect(result.startedCount).toBeGreaterThan(0);
    });

    describe("shouldComplete (custom predicate)", () => {
      it("should stop early with CUSTOM_COMPLETION_SUCCEEDED when the decision completes", async () => {
        const items = [
          { id: "item-0", data: "data1", index: 0 },
          { id: "item-1", data: "data2", index: 1 },
          { id: "item-2", data: "data3", index: 2 },
        ];
        const executor = vi.fn();

        mockParentContext.runInChildContext
          .mockResolvedValueOnce("result1")
          .mockImplementation(
            () => new DurablePromise(() => new Promise(() => {})),
          ); // Never resolves

        const result = await controller.executeItems(
          items,
          executor,
          mockParentContext,
          {
            completionConfig: {
              shouldComplete: ({ completedCount }) =>
                completedCount >= 1 ? completeBatch() : continueBatch(),
            },
          },
        );

        expect(result.successCount).toBe(1);
        expect(result.completionReason).toBe("CUSTOM_COMPLETION_SUCCEEDED");
        expect(result.status).toBe(BatchItemStatus.SUCCEEDED);
        expect(result.startedCount).toBeGreaterThan(0);
      });

      it("should report CUSTOM_COMPLETION_FAILED and throw when the decision outcome is FAILED", async () => {
        const items = [
          { id: "item-0", data: "data1", index: 0 },
          { id: "item-1", data: "data2", index: 1 },
        ];
        const executor = vi.fn();

        // The item succeeds, but the predicate declares the batch failed
        // (e.g. a required quorum can no longer be met).
        mockParentContext.runInChildContext
          .mockResolvedValueOnce("result1")
          .mockImplementation(
            () => new DurablePromise(() => new Promise(() => {})),
          );

        const result = await controller.executeItems(
          items,
          executor,
          mockParentContext,
          {
            completionConfig: {
              shouldComplete: ({ completedCount }) =>
                completedCount >= 1
                  ? completeBatch(CompletionOutcome.FAILED)
                  : continueBatch(),
            },
          },
        );

        expect(result.completionReason).toBe("CUSTOM_COMPLETION_FAILED");
        expect(result.status).toBe(BatchItemStatus.FAILED);
        // No individual item failed, yet the decision marks the batch failed.
        expect(result.failureCount).toBe(0);
        expect(() => result.throwIfError()).toThrow(BatchCompletionError);
        try {
          result.throwIfError();
        } catch (e) {
          expect((e as BatchCompletionError).completionReason).toBe(
            "CUSTOM_COMPLETION_FAILED",
          );
        }
      });

      it("builds the items snapshot only when the predicate reads it", async () => {
        const items = Array.from({ length: 50 }, (_, index) => ({
          id: `item-${index}`,
          data: index,
          index,
        }));
        const mapSpy = vi.spyOn(items, "map");
        mockParentContext.runInChildContext.mockImplementation(
          () => new DurablePromise(async () => "ok"),
        );
        let predicateCalls = 0;

        const result = await controller.executeItems(
          items,
          vi.fn(),
          mockParentContext,
          {
            completionConfig: {
              shouldComplete: ({ successCount, totalCount }) => {
                predicateCalls++;
                return successCount === totalCount
                  ? completeBatch()
                  : continueBatch();
              },
            },
          },
        );

        expect(result.successCount).toBe(50);
        expect(predicateCalls).toBeGreaterThan(100);
        // Only the final completion reason builds a snapshot. The predicate
        // calls that read only counts build none.
        expect(mapSpy.mock.calls.length).toBeLessThanOrEqual(1);
      });

      it("gives the predicate a correct items snapshot when it reads it", async () => {
        const items = [
          { id: "item-0", data: "d0", index: 0, name: "a" },
          { id: "item-1", data: "d1", index: 1, name: "b" },
        ];
        mockParentContext.runInChildContext
          .mockResolvedValueOnce("result1")
          .mockImplementation(
            () => new DurablePromise(() => new Promise(() => {})),
          );
        const seen: unknown[] = [];

        await controller.executeItems(items, vi.fn(), mockParentContext, {
          completionConfig: {
            shouldComplete: (status) => {
              // Two reads in one call return the same snapshot.
              expect(status.items).toBe(status.items);
              seen.push(status.items.map((item) => ({ ...item })));
              return status.successCount >= 1
                ? completeBatch()
                : continueBatch();
            },
          },
        });

        expect(seen).toContainEqual([
          { index: 0, name: "a", status: BatchItemStatus.SUCCEEDED },
          { index: 1, name: "b", status: BatchItemStatus.STARTED },
        ]);
      });

      it("should run all items when the predicate never completes early", async () => {
        const items = [
          { id: "item-0", data: "data1", index: 0 },
          { id: "item-1", data: "data2", index: 1 },
        ];
        const executor = vi.fn();

        mockParentContext.runInChildContext
          .mockResolvedValueOnce("result1")
          .mockResolvedValueOnce("result2");

        const result = await controller.executeItems(
          items,
          executor,
          mockParentContext,
          {
            completionConfig: { shouldComplete: () => continueBatch() },
          },
        );

        expect(result.successCount).toBe(2);
        expect(result.completionReason).toBe("ALL_COMPLETED");
      });

      it("should resolve without hanging when the predicate completes before any item starts", async () => {
        const items = [
          { id: "item-0", data: "data1", index: 0 },
          { id: "item-1", data: "data2", index: 1 },
        ];
        const executor = vi.fn();

        // Predicate signals completion at zero progress; no item should start.
        mockParentContext.runInChildContext.mockImplementation(
          () => new DurablePromise(() => new Promise(() => {})),
        );

        const result = await controller.executeItems(
          items,
          executor,
          mockParentContext,
          {
            completionConfig: { shouldComplete: () => completeBatch() },
          },
        );

        expect(result.all).toHaveLength(0);
        expect(result.completionReason).toBe("CUSTOM_COMPLETION_SUCCEEDED");
        expect(mockParentContext.runInChildContext).not.toHaveBeenCalled();
      });

      it("should complete via per-branch quorum: branches B and C finish (A still running)", async () => {
        // Rule: complete when branch 0 (A) succeeds OR branches 1 and 2 (B, C)
        // both succeed. Uses stable index identity, no names needed.
        const items = [
          { id: "branch-A", data: "a", index: 0 },
          { id: "branch-B", data: "b", index: 1 },
          { id: "branch-C", data: "c", index: 2 },
        ];
        const executor = vi.fn();

        // A never resolves; B and C resolve.
        mockParentContext.runInChildContext
          .mockImplementationOnce(
            () => new DurablePromise(() => new Promise(() => {})),
          )
          .mockResolvedValueOnce("B")
          .mockResolvedValueOnce("C");

        const result = await controller.executeItems(
          items,
          executor,
          mockParentContext,
          {
            completionConfig: {
              shouldComplete: ({ items: s }) => {
                const ok = (i: number) =>
                  s[i]?.status === BatchItemStatus.SUCCEEDED;
                return ok(0) || (ok(1) && ok(2))
                  ? completeBatch()
                  : continueBatch();
              },
            },
          },
        );

        expect(result.successCount).toBe(2);
        expect(result.completionReason).toBe("CUSTOM_COMPLETION_SUCCEEDED");
        expect(result.all[0].status).toBe(BatchItemStatus.STARTED); // A
        expect(result.all[1].status).toBe(BatchItemStatus.SUCCEEDED); // B
        expect(result.all[2].status).toBe(BatchItemStatus.SUCCEEDED); // C
      });

      it("should complete via per-branch quorum: branch A finishes first", async () => {
        const items = [
          { id: "branch-A", data: "a", index: 0 },
          { id: "branch-B", data: "b", index: 1 },
          { id: "branch-C", data: "c", index: 2 },
        ];
        const executor = vi.fn();

        // A resolves; B and C never resolve.
        mockParentContext.runInChildContext
          .mockResolvedValueOnce("A")
          .mockImplementation(
            () => new DurablePromise(() => new Promise(() => {})),
          );

        const result = await controller.executeItems(
          items,
          executor,
          mockParentContext,
          {
            completionConfig: {
              shouldComplete: ({ items: s }) => {
                const ok = (i: number) =>
                  s[i]?.status === BatchItemStatus.SUCCEEDED;
                return ok(0) || (ok(1) && ok(2))
                  ? completeBatch()
                  : continueBatch();
              },
            },
          },
        );

        expect(result.successCount).toBe(1);
        expect(result.completionReason).toBe("CUSTOM_COMPLETION_SUCCEEDED");
        expect(result.all[0].status).toBe(BatchItemStatus.SUCCEEDED); // A
      });
    });

    it("should stop on toleratedFailureCount", async () => {
      const items = [
        { id: "item-0", data: "data1", index: 0 },
        { id: "item-1", data: "data2", index: 1 },
        { id: "item-2", data: "data3", index: 2 },
      ];
      const executor = vi.fn();

      mockParentContext.runInChildContext
        .mockRejectedValueOnce(new Error("error1"))
        .mockRejectedValueOnce(new Error("error2"))
        .mockImplementation(
          () => new DurablePromise(() => new Promise(() => {})),
        );

      const result = await controller.executeItems(
        items,
        executor,
        mockParentContext,
        {
          completionConfig: { toleratedFailureCount: 1 },
        },
      );

      expect(result.failureCount).toBe(2);
      expect(result.completionReason).toBe("FAILURE_TOLERANCE_EXCEEDED");
    });

    it("should stop on toleratedFailurePercentage", async () => {
      const items = [
        { id: "item-0", data: "data1", index: 0 },
        { id: "item-1", data: "data2", index: 1 },
        { id: "item-2", data: "data3", index: 2 },
      ];
      const executor = vi.fn();

      // With 2 failures out of 3 items = 66.67% > 40% tolerance, should stop
      mockParentContext.runInChildContext
        .mockRejectedValueOnce(new Error("error1"))
        .mockRejectedValueOnce(new Error("error2"))
        .mockImplementation(
          () => new DurablePromise(() => new Promise(() => {})),
        );

      const result = await controller.executeItems(
        items,
        executor,
        mockParentContext,
        {
          completionConfig: { toleratedFailurePercentage: 40 },
        },
      );

      expect(result.failureCount).toBe(2);
      expect(result.successCount).toBe(0);
      expect(result.completionReason).toBe("FAILURE_TOLERANCE_EXCEEDED");
    });

    it.each([
      { failures: 7, total: 100, tolerance: 7 },
      { failures: 7, total: 25, tolerance: 28 },
      { failures: 11, total: 20, tolerance: 55 },
      // 18.4% of 375 is 69 exactly. The unrounded product is
      // 6899.999999999999, which would put 69 failures over the limit.
      { failures: 69, total: 375, tolerance: 18.4 },
    ])(
      "tolerates $failures of $total failures at exactly $tolerance%",
      async ({ failures, total, tolerance }) => {
        // (failures / total) * 100 is slightly above the tolerance in
        // floating point for these pairs, so a division-based check stopped
        // the batch at exactly the limit.
        const items = Array.from({ length: total }, (_, index) => ({
          id: `item-${index}`,
          data: index,
          index,
        }));
        let calls = 0;
        mockParentContext.runInChildContext.mockImplementation(() => {
          const call = calls++;
          return new DurablePromise(async () => {
            if (call < failures) throw new Error(`error-${call}`);
            return `result-${call}`;
          });
        });

        const result = await controller.executeItems(
          items,
          vi.fn(),
          mockParentContext,
          {
            maxConcurrency: 1,
            completionConfig: { toleratedFailurePercentage: tolerance },
          },
        );

        expect(calls).toBe(total);
        expect(result.failureCount).toBe(failures);
        expect(result.successCount).toBe(total - failures);
        expect(result.completionReason).toBe("ALL_COMPLETED");
      },
    );

    it("stops once failures go over toleratedFailurePercentage", async () => {
      // 8 of 100 is over 7%, so the batch stops after the 8th failure.
      const items = Array.from({ length: 100 }, (_, index) => ({
        id: `item-${index}`,
        data: index,
        index,
      }));
      let calls = 0;
      mockParentContext.runInChildContext.mockImplementation(() => {
        const call = calls++;
        return new DurablePromise(async () => {
          if (call < 8) throw new Error(`error-${call}`);
          return `result-${call}`;
        });
      });

      const result = await controller.executeItems(
        items,
        vi.fn(),
        mockParentContext,
        {
          maxConcurrency: 1,
          completionConfig: { toleratedFailurePercentage: 7 },
        },
      );

      expect(calls).toBe(8);
      expect(result.completionReason).toBe("FAILURE_TOLERANCE_EXCEEDED");
    });

    it("should handle non-Error rejections", async () => {
      const items = [{ id: "item-0", data: "data1", index: 0 }];
      const executor = vi.fn();

      mockParentContext.runInChildContext.mockRejectedValueOnce("string error");

      const result = await controller.executeItems(
        items,
        executor,
        mockParentContext,
        {},
      );

      expect(result.failureCount).toBe(1);
      expect(result.failed()[0].error).toBeInstanceOf(Error);
      expect(result.failed()[0].error?.message).toBe("string error");
    });

    it("should complete when all items done with failures and minSuccessful met", async () => {
      const items = [
        { id: "item-0", data: "data1", index: 0 },
        { id: "item-1", data: "data2", index: 1 },
      ];
      const executor = vi.fn();

      mockParentContext.runInChildContext
        .mockResolvedValueOnce("result1")
        .mockImplementation(
          () => new DurablePromise(() => new Promise(() => {})),
        ); // Never resolves

      const result = await controller.executeItems(
        items,
        executor,
        mockParentContext,
        {
          completionConfig: { minSuccessful: 1 },
        },
      );

      expect(result.successCount).toBe(1);
      expect(result.failureCount).toBe(0);
      expect(result.startedCount).toBe(1); // Item 1 started but didn't complete
      expect(result.completionReason).toBe("MIN_SUCCESSFUL_REACHED");
    });

    it("should complete when all items finish with some failures but minSuccessful met", async () => {
      const items = [
        { id: "item-0", data: "data1", index: 0 },
        { id: "item-1", data: "data2", index: 1 },
      ];
      const executor = vi.fn();

      // Both items complete, but one fails - this should trigger the uncovered branch
      mockParentContext.runInChildContext
        .mockRejectedValueOnce(new Error("failure"))
        .mockResolvedValueOnce("result1");

      const result = await controller.executeItems(
        items,
        executor,
        mockParentContext,
        {
          completionConfig: { minSuccessful: 1 },
          maxConcurrency: 1, // Force sequential execution to ensure both complete
        },
      );

      expect(result.successCount).toBe(1);
      expect(result.failureCount).toBe(1);
      expect(result.startedCount).toBe(0);
      expect(result.completionReason).toBe("ALL_COMPLETED");
    });

    it("should handle empty completion config (no thresholds defined)", async () => {
      const items = [
        { id: "item-0", data: "data1", index: 0 },
        { id: "item-1", data: "data2", index: 1 },
      ];
      const executor = vi.fn();

      // First item fails - should fail-fast and not process second item
      mockParentContext.runInChildContext.mockRejectedValueOnce(
        new Error("failure"),
      );

      const result = await controller.executeItems(
        items,
        executor,
        mockParentContext,
        {
          completionConfig: {}, // Empty config - should default to fail-fast
          maxConcurrency: 1,
        },
      );

      // Should fail-fast: stop after first failure, second item never starts
      expect(result.successCount).toBe(0);
      expect(result.failureCount).toBe(1);
      expect(result.startedCount).toBe(0); // Second item never started due to fail-fast
      expect(result.completionReason).toBe("FAILURE_TOLERANCE_EXCEEDED");
    });

    it("should handle verbose logging", async () => {
      const verboseController = new ConcurrencyController("verbose-test");
      const items = [{ id: "item-0", data: "data1", index: 0 }];
      const executor = vi.fn();

      mockParentContext.runInChildContext.mockResolvedValueOnce("result");

      const result = await verboseController.executeItems(
        items,
        executor,
        mockParentContext,
        {},
      );

      expect(result.successCount).toBe(1);
    });

    it.each([
      {
        name: "no config",
        config: {},
      },
      {
        name: "completion config",
        config: {
          completionConfig: { minSuccessful: 0, toleratedFailureCount: 5 },
        },
      },
      {
        name: "maxConcurrency set",
        config: { maxConcurrency: 3 },
      },
      {
        name: "empty completion config",
        config: { completionConfig: {} },
      },
      {
        name: "undefined completion config",
        config: { completionConfig: undefined },
      },
    ])("should handle empty items array with $name", async ({ config }) => {
      const result = await controller.executeItems(
        [],
        vi.fn(),
        mockParentContext,
        config,
      );

      expect(result.all).toEqual([]);
      expect(result.successCount).toBe(0);
      expect(result.failureCount).toBe(0);
      expect(result.totalCount).toBe(0);
      expect(result.completionReason).toBe("ALL_COMPLETED");
      expect(result.status).toBe("SUCCEEDED");
    });

    it("should cover remaining edge cases", async () => {
      const items = [{ id: "item-0", data: "data1", index: 0 }];
      const executor = vi.fn();

      // Test the case where completedCount === items.length and no completion config
      mockParentContext.runInChildContext.mockResolvedValueOnce("result");

      const result = await controller.executeItems(
        items,
        executor,
        mockParentContext,
        {},
      );

      expect(result.successCount).toBe(1);
      expect(result.completionReason).toBe("ALL_COMPLETED");
    });

    it("should sort results by index", async () => {
      const items = [
        { id: "item-0", data: "data1", index: 0 },
        { id: "item-1", data: "data2", index: 1 },
      ];
      const executor = vi.fn();

      // Resolve in reverse order
      const resolvers: Array<(value: any) => void> = [];
      mockParentContext.runInChildContext.mockImplementation(() => {
        return new DurablePromise(
          () =>
            new Promise((resolve) => {
              resolvers.push(resolve);
            }),
        );
      });

      const resultPromise = controller.executeItems(
        items,
        executor,
        mockParentContext,
        {},
      );

      // Resolve second item first
      resolvers[1]("result2");
      resolvers[0]("result1");

      const result = await resultPromise;

      expect(result.all[0].index).toBe(0);
      expect(result.all[1].index).toBe(1);
    });

    it("should pass iterationSubType to runInChildContext", async () => {
      const items = [{ id: "item-0", data: "data1", index: 0 }];
      const executor = vi.fn();
      const config = { iterationSubType: "CUSTOM_ITERATION_TYPE" };

      mockParentContext.runInChildContext.mockResolvedValue("result");

      await controller.executeItems(items, executor, mockParentContext, config);

      expect(mockParentContext.runInChildContext).toHaveBeenCalledWith(
        "item-0",
        expect.any(Function),
        {
          subType: "CUSTOM_ITERATION_TYPE",
          serdes: undefined,
          virtualContext: false,
        },
      );
    });

    it("should execute with iterationSubType and cover the actual execution path", async () => {
      // Create a new controller for this test to ensure clean state
      const testController = new ConcurrencyController("test-operation");
      const items = [{ id: "item-0", data: "data1", index: 0 }];
      const executor = vi.fn().mockResolvedValue("test-result");
      const config = { iterationSubType: "TEST_ITERATION_TYPE" };

      // Mock the parent context but let the actual execution happen
      const testParentContext = {
        runInChildContext: vi
          .fn()
          .mockImplementation((itemId, childFunc, options) => {
            // Verify the options contain the iterationSubType
            expect(options).toEqual({
              subType: "TEST_ITERATION_TYPE",
              serdes: undefined,
              virtualContext: false,
            });
            // Execute the child function to trigger the actual code path
            const mockChildContext = {} as any;
            return new DurablePromise(() =>
              Promise.resolve(childFunc(mockChildContext)),
            );
          }),
      } as any;

      const result = await testController.executeItems(
        items,
        executor,
        testParentContext,
        config,
      );

      expect(result.successCount).toBe(1);
      expect(testParentContext.runInChildContext).toHaveBeenCalledWith(
        "item-0",
        expect.any(Function),
        {
          subType: "TEST_ITERATION_TYPE",
          serdes: undefined,
          virtualContext: false,
        },
      );
    });
  });
});
