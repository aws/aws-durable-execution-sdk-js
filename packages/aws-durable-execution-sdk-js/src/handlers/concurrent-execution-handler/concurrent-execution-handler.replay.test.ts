import {
  vi,
  describe,
  it,
  expect,
  beforeEach,
  type Mocked,
  type Mock,
} from "vitest";
import { ConcurrencyController } from "./concurrent-execution-handler";
import {
  DurableLogger,
  DurableContext,
  DurableExecutionMode,
  ExecutionContext,
  DurablePromise,
} from "../../types";
import { OperationStatus, OperationType } from "../../types/wire";
import {
  NestingType,
  BatchItemStatus,
  type BatchResult,
} from "../../types/batch";
import {
  BatchResultImpl,
  createBatchResultSerdes,
  markBatchFullResultPayload,
} from "./batch-result";
import { TerminationReason } from "../../termination-manager/types";
import { OperationLifecycleState } from "../../types/operation-lifecycle-state";
import type { Checkpoint } from "../../utils/checkpoint/checkpoint-helper";

describe("ConcurrencyController - Replay Mode", () => {
  let controller: ConcurrencyController<DurableLogger>;
  let mockParentContext: Mocked<DurableContext<DurableLogger>>;
  let mockExecutionContext: Mocked<ExecutionContext>;
  let mockSkipNextOperation: Mock;

  beforeEach(() => {
    // Summarized replay skips items it does not re-execute by advancing the
    // step cursor of the context runInChildContext runs on (parentContext).
    mockSkipNextOperation = vi.fn();
    controller = new ConcurrencyController("test-operation");
    mockParentContext = {
      runInChildContext: vi.fn(),
      skipNextOperation: mockSkipNextOperation,
    } as any;
    mockExecutionContext = {
      getStepData: vi.fn(),
    } as any;
  });

  it("should replay only completed items in ReplaySucceededContext mode", async () => {
    const items = [
      { id: "item-0", data: "data1", index: 0 },
      { id: "item-1", data: "data2", index: 1 },
      { id: "item-2", data: "data3", index: 2 },
    ];
    const executor = vi.fn();
    const entityId = "parent-step";

    const initialResultSummary = JSON.stringify({
      type: "MapResult",
      totalCount: 2,
      successCount: 2,
      failureCount: 0,
      completionReason: "ALL_COMPLETED",
      status: "SUCCEEDED",
    });

    mockExecutionContext.getStepData.mockImplementation((id: string) => {
      if (id === entityId) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
          ContextDetails: { Result: initialResultSummary },
        };
      }
      if (id === `${entityId}-1` || id === `${entityId}-2`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
        };
      }
      return undefined;
    });

    mockParentContext.runInChildContext.mockImplementation(
      (nameOrFn, fnOrConfig) => {
        const fn = typeof nameOrFn === "function" ? nameOrFn : fnOrConfig;
        return new DurablePromise(async () => {
          return await (fn as any)({} as any);
        });
      },
    );

    executor.mockResolvedValueOnce("result1").mockResolvedValueOnce("result2");

    const result = await controller.executeItems(
      items,
      executor,
      mockParentContext,
      {},
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    expect(result.successCount).toBe(2);
    expect(result.totalCount).toBe(2);
    expect(mockParentContext.runInChildContext).toHaveBeenCalledTimes(2);
  });

  it("keeps undefined successful items in order when rebuilding a summarized replay", async () => {
    const items = [0, 1, 2, 3].map((index) => ({
      id: `item-${index}`,
      data: index,
      index,
    }));
    const executor = vi.fn();
    const entityId = "parent-step";
    const summary = JSON.stringify({
      type: "MapResult",
      totalCount: 4,
      successCount: 4,
      failureCount: 0,
      completionReason: "ALL_COMPLETED",
      status: "SUCCEEDED",
    });

    mockExecutionContext.getStepData.mockImplementation((id: string) => {
      if (id === entityId) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
          ContextDetails: { Result: summary },
        };
      }
      if (items.some((item) => `${entityId}-${item.index + 1}` === id)) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
        };
      }
      return undefined;
    });
    mockParentContext.runInChildContext.mockImplementation(
      (nameOrFn, fnOrConfig) => {
        const fn = typeof nameOrFn === "function" ? nameOrFn : fnOrConfig;
        return new DurablePromise(async () => await (fn as any)({} as any));
      },
    );
    executor
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(10)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(30);

    const result = await controller.executeItems(
      items,
      executor,
      mockParentContext,
      {},
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    expect(result.successCount).toBe(4);
    expect(result.succeeded().map((item) => item.index)).toEqual([0, 1, 2, 3]);
    expect(result.getResults()).toStrictEqual([undefined, 10, undefined, 30]);
    expect(mockParentContext.runInChildContext).toHaveBeenCalledTimes(4);
  });

  it("does not rebuild a virtual item that was mid-flight, when only its first operation succeeded", async () => {
    // Regression cover for terminality-by-first-operation being unsound.
    //
    // A FLAT (virtual) item has no context checkpoint, so its own operations
    // have to be consulted. An item still in flight at suspension can have a
    // SUCCEEDED first operation and an unfinished second one. Treating the
    // first operation as the signal would classify it finished and re-drive it:
    // its unfinished operations would execute for real (duplicating side
    // effects) and the rebuilt batch would contain an item the live run never
    // completed -- the divergence this replay path exists to avoid.
    //
    // No per-item statuses are recorded here, so this exercises the probe used
    // for summaries written before that field existed.
    const items = [
      { id: "item-0", data: "d0", index: 0 },
      { id: "item-1", data: "d1", index: 1 },
    ];
    const executor = vi.fn();
    const entityId = "parent-step";

    const initialResultSummary = JSON.stringify({
      type: "MapResult",
      totalCount: 1,
      successCount: 1,
      failureCount: 0,
      completionReason: "MIN_SUCCESSFUL_REACHED",
      status: "SUCCEEDED",
      // Deliberately no itemStatuses: legacy checkpoint.
    });

    mockExecutionContext.getStepData.mockImplementation((id: string) => {
      if (id === entityId) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
          ContextDetails: { Result: initialResultSummary },
        };
      }
      // Item 0 finished: its single operation is terminal.
      if (id === `${entityId}-1-1`) {
        return {
          Id: id,
          Type: OperationType.STEP,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
        };
      }
      // Item 1 was mid-flight: first operation done, second still STARTED.
      if (id === `${entityId}-2-1`) {
        return {
          Id: id,
          Type: OperationType.STEP,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
        };
      }
      if (id === `${entityId}-2-2`) {
        return {
          Id: id,
          Type: OperationType.STEP,
          StartTimestamp: new Date(),
          Status: OperationStatus.STARTED,
        };
      }
      // Virtual item contexts are never checkpointed.
      return undefined;
    });

    mockParentContext.runInChildContext.mockImplementation(
      (nameOrFn, fnOrConfig) => {
        const fn = typeof nameOrFn === "function" ? nameOrFn : fnOrConfig;
        return new DurablePromise(async () => {
          return await (fn as any)({} as any);
        });
      },
    );
    executor.mockResolvedValue("result0");

    const result = await controller.executeItems(
      items,
      executor,
      mockParentContext,
      { nesting: NestingType.FLAT },
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    // Only item 0 is rebuilt. Item 1 is skipped, not re-driven.
    expect(result.successCount).toBe(1);
    expect(result.totalCount).toBe(1);
    expect(mockParentContext.runInChildContext).toHaveBeenCalledTimes(1);
    expect(mockSkipNextOperation).toHaveBeenCalledTimes(1);
  });

  it("rebuilds virtual items from recorded per-item statuses, including ones that checkpointed nothing", async () => {
    // A virtual item whose body creates no durable operation leaves no trace at
    // all, so no probe can distinguish it from an item that never started. The
    // per-item statuses recorded in the summary are the only signal, and they
    // also settle the ambiguity of a mid-flight multi-operation item.
    //
    // Item 0 succeeded with no operations of its own, item 1 failed, item 2 was
    // never completed.
    const items = [
      { id: "item-0", data: "d0", index: 0 },
      { id: "item-1", data: "d1", index: 1 },
      { id: "item-2", data: "d2", index: 2 },
    ];
    const executor = vi.fn();
    const entityId = "parent-step";

    const initialResultSummary = JSON.stringify({
      type: "MapResult",
      totalCount: 2,
      successCount: 1,
      failureCount: 1,
      completionReason: "ALL_COMPLETED",
      status: "FAILED",
      itemStatuses: "SF-",
    });

    mockExecutionContext.getStepData.mockImplementation((id: string) => {
      if (id === entityId) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
          ContextDetails: { Result: initialResultSummary },
        };
      }
      // Nothing checkpointed beneath any item.
      return undefined;
    });

    mockParentContext.runInChildContext.mockImplementation(
      (nameOrFn, fnOrConfig) => {
        const fn = typeof nameOrFn === "function" ? nameOrFn : fnOrConfig;
        return new DurablePromise(async () => {
          return await (fn as any)({} as any);
        });
      },
    );
    executor
      .mockResolvedValueOnce("result0")
      .mockRejectedValueOnce(new Error("item 1 failed"));

    const result = await controller.executeItems(
      items,
      executor,
      mockParentContext,
      { nesting: NestingType.FLAT },
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    expect(result.successCount).toBe(1);
    expect(result.failureCount).toBe(1);
    expect(result.totalCount).toBe(2);
    // Items 0 and 1 re-driven; item 2 skipped.
    expect(mockParentContext.runInChildContext).toHaveBeenCalledTimes(2);
    expect(mockSkipNextOperation).toHaveBeenCalledTimes(1);
  });

  it("prefers recorded statuses over an item's own context checkpoint", async () => {
    // Pins the precedence. The recorded statuses are what the live BatchResult
    // contained, so they win over the item's context record: a child that
    // settled after the batch completed early has a terminal context but was
    // never part of the live result, and rebuilding it would add an item the
    // live run never reported.
    //
    // Item 1 here has a SUCCEEDED context AND a SUCCEEDED first operation, yet
    // the recorded statuses say it did not complete. It must stay non-terminal.
    const items = [
      { id: "item-0", data: "d0", index: 0 },
      { id: "item-1", data: "d1", index: 1 },
    ];
    const executor = vi.fn();
    const entityId = "parent-step";

    const initialResultSummary = JSON.stringify({
      type: "MapResult",
      totalCount: 1,
      successCount: 1,
      failureCount: 0,
      completionReason: "MIN_SUCCESSFUL_REACHED",
      status: "SUCCEEDED",
      itemStatuses: "S-",
    });

    mockExecutionContext.getStepData.mockImplementation((id: string) => {
      if (id === entityId) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
          ContextDetails: { Result: initialResultSummary },
        };
      }
      // Both items have terminal records of their own; only the statuses
      // distinguish them.
      if (
        id === `${entityId}-1` ||
        id === `${entityId}-2` ||
        id === `${entityId}-1-1` ||
        id === `${entityId}-2-1`
      ) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
        };
      }
      return undefined;
    });

    mockParentContext.runInChildContext.mockImplementation(
      (nameOrFn, fnOrConfig) => {
        const fn = typeof nameOrFn === "function" ? nameOrFn : fnOrConfig;
        return new DurablePromise(async () => {
          return await (fn as any)({} as any);
        });
      },
    );
    executor.mockResolvedValue("result0");

    const result = await controller.executeItems(
      items,
      executor,
      mockParentContext,
      {},
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    expect(result.successCount).toBe(1);
    expect(result.totalCount).toBe(1);
    expect(mockParentContext.runInChildContext).toHaveBeenCalledTimes(1);
    expect(mockSkipNextOperation).toHaveBeenCalledTimes(1);
  });

  it("reads per-item statuses from a full BatchResult payload (childOperationsDepth path)", async () => {
    // childOperationsDepth sets ReplayChildren while checkpointing the FULL
    // serialized result, so the summary generator never runs and there is no
    // itemStatuses field. That payload already carries `all: [{ index, status }]`,
    // which is read as the same signal — otherwise this path would still drop
    // FLAT items with no durable operations of their own.
    const items = [
      { id: "item-0", data: "d0", index: 0 },
      { id: "item-1", data: "d1", index: 1 },
      { id: "item-2", data: "d2", index: 2 },
    ];
    const executor = vi.fn();
    const entityId = "parent-step";

    const fullResultPayload = JSON.stringify({
      all: [
        { index: 0, result: "r0", status: "SUCCEEDED" },
        { index: 1, error: { message: "boom" }, status: "FAILED" },
        { index: 2, status: "STARTED" },
      ],
      completionReason: "ALL_COMPLETED",
    });

    mockExecutionContext.getStepData.mockImplementation((id: string) => {
      if (id === entityId) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
          ContextDetails: { Result: fullResultPayload },
        };
      }
      // Virtual items: nothing checkpointed beneath them.
      return undefined;
    });

    mockParentContext.runInChildContext.mockImplementation(
      (nameOrFn, fnOrConfig) => {
        const fn = typeof nameOrFn === "function" ? nameOrFn : fnOrConfig;
        return new DurablePromise(async () => {
          return await (fn as any)({} as any);
        });
      },
    );
    executor
      .mockResolvedValueOnce("result0")
      .mockRejectedValueOnce(new Error("item 1 failed"));

    const result = await controller.executeItems(
      items,
      executor,
      mockParentContext,
      { nesting: NestingType.FLAT },
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    expect(result.successCount).toBe(1);
    expect(result.failureCount).toBe(1);
    expect(mockParentContext.runInChildContext).toHaveBeenCalledTimes(2);
    expect(mockSkipNextOperation).toHaveBeenCalledTimes(1);
  });

  it("reads the recorded reason and statuses through a non-JSON batch serdes", async () => {
    // Under childOperationsDepth the payload is the full result written by
    // the configured serdes. Here it is base64, so JSON.parse cannot read it.
    // Live, item 0 reached minSuccessful and item 1 was still STARTED, but
    // item 1 recorded its success before the batch finished. Replay must
    // keep the live result, not count item 1 and re-infer ALL_COMPLETED.
    const items = [
      { id: "item-0", data: "d0", index: 0 },
      { id: "item-1", data: "d1", index: 1 },
    ];
    const executor = vi.fn().mockResolvedValue("r0");
    const entityId = "parent-step";
    const base64Serdes = {
      serialize: async (value: unknown) =>
        Buffer.from(JSON.stringify(value)).toString("base64"),
      deserialize: async (data: string | undefined) =>
        data === undefined
          ? undefined
          : JSON.parse(Buffer.from(data, "base64").toString("utf8")),
    };
    const payload = markBatchFullResultPayload(
      await base64Serdes.serialize({
        all: [
          { index: 0, result: "r0", status: "SUCCEEDED" },
          { index: 1, status: "STARTED" },
        ],
        completionReason: "MIN_SUCCESSFUL_REACHED",
      }),
    );

    mockExecutionContext.getStepData.mockImplementation((id: string) => {
      if (id === entityId) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
          ContextDetails: { Result: payload, ReplayChildren: true },
        };
      }
      if (id === `${entityId}-1` || id === `${entityId}-2`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
        };
      }
      return undefined;
    });
    mockParentContext.runInChildContext.mockImplementation(
      (nameOrFn, fnOrConfig) => {
        const fn = typeof nameOrFn === "function" ? nameOrFn : fnOrConfig;
        return new DurablePromise(async () => await (fn as any)({} as any));
      },
    );

    const result = await controller.executeItems(
      items,
      executor,
      mockParentContext,
      { serdes: base64Serdes, completionConfig: { minSuccessful: 1 } },
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    expect(result.completionReason).toBe("MIN_SUCCESSFUL_REACHED");
    expect(result.getResults()).toEqual(["r0"]);
    expect(mockParentContext.runInChildContext).toHaveBeenCalledTimes(1);
    expect(mockSkipNextOperation).toHaveBeenCalledTimes(1);
  });

  it("keeps the batch context EXECUTING while an async batch serdes reads", async () => {
    const items = [
      { id: "item-0", data: "d0", index: 0 },
      { id: "item-1", data: "d1", index: 1 },
    ];
    const executor = vi.fn().mockResolvedValue("r0");
    const entityId = "parent-step";
    const checkpoint = {
      markOperationState: vi.fn(),
    } as unknown as Checkpoint;
    const markOperationState = vi.mocked(checkpoint.markOperationState);
    let statesDuringRead: OperationLifecycleState[] = [];
    const base64Serdes = {
      serialize: async (value: unknown) =>
        Buffer.from(JSON.stringify(value)).toString("base64"),
      deserialize: async (data: string | undefined) => {
        statesDuringRead = markOperationState.mock.calls.map(
          ([, state]) => state,
        );
        await new Promise((resolve) => setImmediate(resolve));
        return data === undefined
          ? undefined
          : JSON.parse(Buffer.from(data, "base64").toString("utf8"));
      },
    };
    const payload = markBatchFullResultPayload(
      await base64Serdes.serialize({
        all: [
          { index: 0, result: "r0", status: "SUCCEEDED" },
          { index: 1, status: "STARTED" },
        ],
        completionReason: "MIN_SUCCESSFUL_REACHED",
      }),
    );

    mockExecutionContext.getStepData.mockImplementation((id: string) => {
      if (id === entityId) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
          ContextDetails: { Result: payload, ReplayChildren: true },
        };
      }
      if (id === `${entityId}-1` || id === `${entityId}-2`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
        };
      }
      return undefined;
    });
    mockParentContext.runInChildContext.mockImplementation(
      (nameOrFn, fnOrConfig) => {
        const fn = typeof nameOrFn === "function" ? nameOrFn : fnOrConfig;
        return new DurablePromise(async () => await (fn as any)({} as any));
      },
    );

    await controller.executeItems(
      items,
      executor,
      mockParentContext,
      { serdes: base64Serdes, completionConfig: { minSuccessful: 1 } },
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
      checkpoint,
    );

    expect(statesDuringRead).toEqual([OperationLifecycleState.EXECUTING]);
    expect(markOperationState).toHaveBeenLastCalledWith(
      entityId,
      OperationLifecycleState.COMPLETED,
    );
  });

  it("reads a BatchResult instance returned by the batch serdes", async () => {
    // A serdes built on createBatchResultSerdes returns a BatchResultImpl,
    // whose `all` holds the item statuses.
    const items = [
      { id: "item-0", data: "d0", index: 0 },
      { id: "item-1", data: "d1", index: 1 },
    ];
    const executor = vi.fn().mockResolvedValue("r0");
    const entityId = "parent-step";
    const inner = createBatchResultSerdes<string>();
    const context = { entityId, durableExecutionArn: "arn:test" };
    const wrapped = {
      serialize: async (value: BatchResult<string> | undefined) =>
        Buffer.from(
          (await inner.serialize(value, context)) ?? "",
          "utf8",
        ).toString("base64"),
      deserialize: async (data: string | undefined) =>
        inner.deserialize(
          data === undefined
            ? undefined
            : Buffer.from(data, "base64").toString("utf8"),
          context,
        ),
    };
    const payload = markBatchFullResultPayload(
      await wrapped.serialize(
        new BatchResultImpl<string>(
          [
            { index: 0, result: "r0", status: BatchItemStatus.SUCCEEDED },
            { index: 1, status: BatchItemStatus.STARTED },
          ],
          "MIN_SUCCESSFUL_REACHED",
        ),
      ),
    );

    mockExecutionContext.getStepData.mockImplementation((id: string) => {
      if (id === entityId) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
          ContextDetails: { Result: payload, ReplayChildren: true },
        };
      }
      if (id === `${entityId}-1` || id === `${entityId}-2`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
        };
      }
      return undefined;
    });
    mockParentContext.runInChildContext.mockImplementation(
      (nameOrFn, fnOrConfig) => {
        const fn = typeof nameOrFn === "function" ? nameOrFn : fnOrConfig;
        return new DurablePromise(async () => await (fn as any)({} as any));
      },
    );

    const result = await controller.executeItems(
      items,
      executor,
      mockParentContext,
      { serdes: wrapped, completionConfig: { minSuccessful: 1 } },
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    expect(result.completionReason).toBe("MIN_SUCCESSFUL_REACHED");
    expect(result.getResults()).toEqual(["r0"]);
  });

  it("does not read an unmarked summary through the batch serdes", async () => {
    // An empty batch writes itemStatuses "", which fails the marker check.
    // The payload is still the SDK's own JSON summary, so the serdes is not
    // asked to read it.
    const deserialize = vi.fn();
    const entityId = "parent-step";
    const summary = JSON.stringify({
      type: "MapResult",
      totalCount: 0,
      itemStatuses: "",
    });
    mockExecutionContext.getStepData.mockImplementation((id: string) =>
      id === entityId
        ? {
            Id: id,
            Type: OperationType.CONTEXT,
            StartTimestamp: new Date(),
            Status: OperationStatus.SUCCEEDED,
            ContextDetails: { Result: summary, ReplayChildren: true },
          }
        : undefined,
    );

    const result = await controller.executeItems(
      [],
      vi.fn(),
      mockParentContext,
      { serdes: { serialize: vi.fn(), deserialize } },
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    expect(deserialize).not.toHaveBeenCalled();
    expect(result.totalCount).toBe(0);
  });

  it("parses a marked full result directly when no serdes is configured", async () => {
    const items = [{ id: "item-0", data: "d0", index: 0 }];
    const entityId = "parent-step";
    const payload = markBatchFullResultPayload(
      JSON.stringify({
        all: [{ index: 0, result: "r0", status: "SUCCEEDED" }],
        completionReason: "ALL_COMPLETED",
      }),
    );
    mockExecutionContext.getStepData.mockImplementation((id: string) => {
      if (id === entityId) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
          ContextDetails: { Result: payload, ReplayChildren: true },
        };
      }
      if (id === `${entityId}-1`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
        };
      }
      return undefined;
    });
    mockParentContext.runInChildContext.mockImplementation(
      (nameOrFn, fnOrConfig) => {
        const fn = typeof nameOrFn === "function" ? nameOrFn : fnOrConfig;
        return new DurablePromise(async () => await (fn as any)({} as any));
      },
    );

    const result = await controller.executeItems(
      items,
      vi.fn().mockResolvedValue("r0"),
      mockParentContext,
      {},
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    expect(result.completionReason).toBe("ALL_COMPLETED");
    expect(result.getResults()).toEqual(["r0"]);
  });

  it("keeps the custom completion reason of a recorded empty batch", async () => {
    const entityId = "parent-step";
    const serdes = createBatchResultSerdes();
    const payload = markBatchFullResultPayload(
      (await serdes.serialize(
        new BatchResultImpl([], "CUSTOM_COMPLETION_FAILED"),
        { entityId, durableExecutionArn: "arn:test" },
      )) ?? "",
    );
    mockExecutionContext.getStepData.mockImplementation((id: string) =>
      id === entityId
        ? {
            Id: id,
            Type: OperationType.CONTEXT,
            StartTimestamp: new Date(),
            Status: OperationStatus.SUCCEEDED,
            ContextDetails: { Result: payload, ReplayChildren: true },
          }
        : undefined,
    );

    const result = await controller.executeItems(
      [],
      vi.fn(),
      mockParentContext,
      { serdes },
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    expect(result.completionReason).toBe("CUSTOM_COMPLETION_FAILED");
    expect(result.totalCount).toBe(0);
  });

  it("re-infers the reason when the batch serdes does not recognise a full result", async () => {
    // createBatchResultSerdes reads an unrecognised full-result payload as an
    // empty ALL_COMPLETED result, which must not replace the re-inferred reason.
    const items = [
      { id: "item-0", data: "d0", index: 0 },
      { id: "item-1", data: "d1", index: 1 },
    ];
    const executor = vi.fn().mockResolvedValue("r0");
    const entityId = "parent-step";
    const summary = markBatchFullResultPayload(
      JSON.stringify({ custom: "summary", n: 1 }),
    );
    mockExecutionContext.getStepData.mockImplementation((id: string) => {
      if (id === entityId) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
          ContextDetails: { Result: summary, ReplayChildren: true },
        };
      }
      if (id === `${entityId}-1`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
        };
      }
      return undefined;
    });
    mockParentContext.runInChildContext.mockImplementation(
      (nameOrFn, fnOrConfig) => {
        const fn = typeof nameOrFn === "function" ? nameOrFn : fnOrConfig;
        return new DurablePromise(async () => await (fn as any)({} as any));
      },
    );

    const result = await controller.executeItems(
      items,
      executor,
      mockParentContext,
      {
        serdes: createBatchResultSerdes<string>(),
        completionConfig: { minSuccessful: 1 },
      },
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    expect(result.completionReason).toBe("MIN_SUCCESSFUL_REACHED");
    expect(result.getResults()).toEqual(["r0"]);
  });

  it("re-infers a legacy free-form summary instead of reading it through the batch serdes", async () => {
    // An SDK between #696 and #759 checkpointed a custom summaryGenerator's
    // raw string. The batch serdes did not write that string and can throw on
    // it. Replay must still re-infer from the child checkpoints.
    const items = [
      { id: "item-0", data: "d0", index: 0 },
      { id: "item-1", data: "d1", index: 1 },
    ];
    const executor = vi.fn().mockResolvedValue("r0");
    const entityId = "parent-step";
    const deserialize = vi.fn(async () => {
      throw new Error("not a serialized batch result");
    });
    const terminate = vi.fn();
    (mockExecutionContext as any).terminationManager = { terminate };
    mockExecutionContext.getStepData.mockImplementation((id: string) => {
      if (id === entityId) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
          ContextDetails: { Result: "42 done", ReplayChildren: true },
        };
      }
      if (id === `${entityId}-1`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
        };
      }
      return undefined;
    });
    mockParentContext.runInChildContext.mockImplementation(
      (nameOrFn, fnOrConfig) => {
        const fn = typeof nameOrFn === "function" ? nameOrFn : fnOrConfig;
        return new DurablePromise(async () => await (fn as any)({} as any));
      },
    );

    const result = await controller.executeItems(
      items,
      executor,
      mockParentContext,
      {
        serdes: { serialize: vi.fn(), deserialize },
        completionConfig: { minSuccessful: 1 },
      },
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    expect(result.completionReason).toBe("MIN_SUCCESSFUL_REACHED");
    expect(result.getResults()).toEqual(["r0"]);
    expect(deserialize).not.toHaveBeenCalled();
    expect(terminate).not.toHaveBeenCalled();
  });

  it.each([
    ["non-JSON", "opaque"],
    [
      "JSON-shaped",
      JSON.stringify({
        all: "ciphertext",
        completionReason: "MIN_SUCCESSFUL_REACHED",
      }),
    ],
  ])(
    "fails replay when the batch serdes cannot read a %s recorded result",
    async (_label, rawPayload) => {
      // A temporary serdes read failure must fail the invocation with an
      // invocation error, not quietly re-infer a different result from the
      // child records. This also covers a full result whose serialized JSON
      // has batch-looking fields.
      const items = [
        { id: "item-0", data: "d0", index: 0 },
        { id: "item-1", data: "d1", index: 1 },
      ];
      const executor = vi.fn().mockResolvedValue("r0");
      const entityId = "parent-step";
      const readFailure = new Error("cannot read");
      const throwingSerdes = {
        serialize: async () => "opaque",
        deserialize: async () => {
          throw readFailure;
        },
      };

      mockExecutionContext.getStepData.mockImplementation((id: string) => {
        if (id === entityId) {
          return {
            Id: id,
            Type: OperationType.CONTEXT,
            StartTimestamp: new Date(),
            Status: OperationStatus.SUCCEEDED,
            ContextDetails: {
              Result: markBatchFullResultPayload(rawPayload),
              ReplayChildren: true,
            },
          };
        }
        if (id === `${entityId}-1` || id === `${entityId}-2`) {
          return {
            Id: id,
            Type: OperationType.CONTEXT,
            StartTimestamp: new Date(),
            Status: OperationStatus.SUCCEEDED,
          };
        }
        return undefined;
      });
      mockParentContext.runInChildContext.mockImplementation(
        (nameOrFn, fnOrConfig) => {
          const fn = typeof nameOrFn === "function" ? nameOrFn : fnOrConfig;
          return new DurablePromise(async () => await (fn as any)({} as any));
        },
      );

      const terminate = vi.fn();
      (mockExecutionContext as any).terminationManager = { terminate };

      void controller.executeItems(
        items,
        executor,
        mockParentContext,
        { serdes: throwingSerdes, completionConfig: { minSuccessful: 1 } },
        DurableExecutionMode.ReplaySucceededContext,
        entityId,
        mockExecutionContext,
      );

      // The SDK's serdes termination ends the invocation with
      // SerdesFailedError, so Lambda retries. It must not re-infer.
      await vi.waitFor(() =>
        expect(terminate).toHaveBeenCalledWith({
          reason: TerminationReason.SERDES_FAILED,
          message: expect.stringContaining("cannot read"),
        }),
      );
      expect(executor).not.toHaveBeenCalled();
    },
  );

  it("ignores a crafted or malformed itemStatuses value and falls back", async () => {
    // Legacy payloads can carry arbitrary JSON. A value outside the marker
    // alphabet must not be read as terminality; replay falls back to the item's
    // own records instead.
    const items = [{ id: "item-0", data: "d0", index: 0 }];
    const executor = vi.fn();
    const entityId = "parent-step";

    const craftedSummary = JSON.stringify({
      type: "MapResult",
      totalCount: 1,
      successCount: 1,
      failureCount: 0,
      completionReason: "ALL_COMPLETED",
      status: "SUCCEEDED",
      itemStatuses: "not-markers",
    });

    mockExecutionContext.getStepData.mockImplementation((id: string) => {
      if (id === entityId) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
          ContextDetails: { Result: craftedSummary },
        };
      }
      if (id === `${entityId}-1`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
        };
      }
      return undefined;
    });

    mockParentContext.runInChildContext.mockImplementation(
      (nameOrFn, fnOrConfig) => {
        const fn = typeof nameOrFn === "function" ? nameOrFn : fnOrConfig;
        return new DurablePromise(async () => {
          return await (fn as any)({} as any);
        });
      },
    );
    executor.mockResolvedValue("result0");

    const result = await controller.executeItems(
      items,
      executor,
      mockParentContext,
      {},
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    // Rebuilt from the context record, not from the crafted string.
    expect(result.successCount).toBe(1);
  });

  it("skips an item whose recorded status is terminal but whose context checkpoint is not", async () => {
    // The other direction of the disagreement, and the one that must not
    // re-drive. Skipping an item the statuses call finished is benign; re-driving
    // one whose context checkpoint is still non-terminal hangs: in
    // ReplaySucceededContext, runInChildContext goes through
    // checkForNonResolvingPromise, which returns a never-resolving promise when
    // the pending step id has a non-terminal checkpoint. replayItems would await
    // it forever, the invocation would time out, and the retry would land in the
    // same state (issue #751).
    //
    // Item 1 is marked "S" but its context record is STARTED, so it is skipped.
    const items = [
      { id: "item-0", data: "d0", index: 0 },
      { id: "item-1", data: "d1", index: 1 },
    ];
    const executor = vi.fn();
    const entityId = "parent-step";

    const initialResultSummary = JSON.stringify({
      type: "MapResult",
      totalCount: 2,
      successCount: 2,
      failureCount: 0,
      completionReason: "ALL_COMPLETED",
      status: "SUCCEEDED",
      itemStatuses: "SS",
    });

    mockExecutionContext.getStepData.mockImplementation((id: string) => {
      if (id === entityId) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
          ContextDetails: { Result: initialResultSummary },
        };
      }
      if (id === `${entityId}-1`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
        };
      }
      // Item 1's context never finished, despite the recorded "S".
      if (id === `${entityId}-2`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.STARTED,
        };
      }
      return undefined;
    });

    mockParentContext.runInChildContext.mockImplementation(
      (nameOrFn, fnOrConfig) => {
        const fn = typeof nameOrFn === "function" ? nameOrFn : fnOrConfig;
        return new DurablePromise(async () => {
          return await (fn as any)({} as any);
        });
      },
    );
    executor.mockResolvedValue("result0");

    const result = await controller.executeItems(
      items,
      executor,
      mockParentContext,
      {},
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    // Only item 0 rebuilt; item 1 skipped rather than re-driven into a hang.
    expect(result.successCount).toBe(1);
    expect(mockParentContext.runInChildContext).toHaveBeenCalledTimes(1);
    expect(mockSkipNextOperation).toHaveBeenCalledTimes(1);
  });

  it("should handle failed items during replay", async () => {
    const items = [
      { id: "item-0", data: "data1", index: 0 },
      { id: "item-1", data: "data2", index: 1 },
    ];
    const executor = vi.fn();
    const entityId = "parent-step";

    const initialResultSummary = JSON.stringify({
      type: "MapResult",
      totalCount: 2,
      successCount: 1,
      failureCount: 1,
      completionReason: "ALL_COMPLETED",
      status: "FAILED",
    });

    mockExecutionContext.getStepData.mockImplementation((id: string) => {
      if (id === entityId) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
          ContextDetails: { Result: initialResultSummary },
        };
      }
      if (id === `${entityId}-1`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
        };
      }
      if (id === `${entityId}-2`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.FAILED,
        };
      }
      return undefined;
    });

    mockParentContext.runInChildContext.mockImplementation(
      (nameOrFn, fnOrConfig) => {
        const name = typeof nameOrFn === "string" ? nameOrFn : undefined;
        const fn = typeof nameOrFn === "function" ? nameOrFn : fnOrConfig;
        return new DurablePromise(async () => {
          if (name === "item-1") {
            throw new Error("Replay error");
          }
          return await (fn as any)({} as any);
        });
      },
    );

    executor.mockResolvedValueOnce("result1");

    const result = await controller.executeItems(
      items,
      executor,
      mockParentContext,
      {},
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    expect(result.successCount).toBe(1);
    expect(result.failureCount).toBe(1);
    expect(result.totalCount).toBe(2);
  });

  it("should stop replay early when target count is reached", async () => {
    const items = [
      { id: "item-0", data: "data1", index: 0 },
      { id: "item-1", data: "data2", index: 1 },
      { id: "item-2", data: "data3", index: 2 },
      { id: "item-3", data: "data4", index: 3 },
    ];
    const executor = vi.fn();
    const entityId = "parent-step";

    const initialResultSummary = JSON.stringify({
      type: "MapResult",
      totalCount: 2,
      successCount: 2,
      failureCount: 0,
      completionReason: "ALL_COMPLETED",
      status: "SUCCEEDED",
    });

    mockExecutionContext.getStepData.mockImplementation((id: string) => {
      if (id === entityId) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
          ContextDetails: { Result: initialResultSummary },
        };
      }
      if (id === `${entityId}-1` || id === `${entityId}-2`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
        };
      }
      return undefined;
    });

    mockParentContext.runInChildContext.mockResolvedValue("result");
    executor.mockResolvedValue("result");

    const result = await controller.executeItems(
      items,
      executor,
      mockParentContext,
      {},
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    expect(result.totalCount).toBe(2);
    expect(mockParentContext.runInChildContext).toHaveBeenCalledTimes(2);
  });

  it("should skip incomplete items during replay", async () => {
    const items = [
      { id: "item-0", data: "data1", index: 0 },
      { id: "item-1", data: "data2", index: 1 },
      { id: "item-2", data: "data3", index: 2 },
    ];
    const executor = vi.fn();
    const entityId = "parent-step";

    // Items 0 and 2 completed, item 1 was incomplete
    const initialResultSummary = JSON.stringify({
      type: "MapResult",
      totalCount: 2,
      successCount: 2,
      failureCount: 0,
      completionReason: "ALL_COMPLETED",
      status: "SUCCEEDED",
    });

    mockExecutionContext.getStepData.mockImplementation((id: string) => {
      if (id === entityId) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
          ContextDetails: { Result: initialResultSummary },
        };
      }
      if (id === `${entityId}-1`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
        };
      }
      // Item 1 incomplete (entityId-2)
      if (id === `${entityId}-2`) {
        return undefined;
      }
      // Item 2 completed (entityId-3)
      if (id === `${entityId}-3`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
        };
      }
      return undefined;
    });

    mockParentContext.runInChildContext.mockResolvedValue("result");
    executor.mockResolvedValue("result");

    const result = await controller.executeItems(
      items,
      executor,
      mockParentContext,
      {},
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    expect(result.totalCount).toBe(2);
    expect(mockParentContext.runInChildContext).toHaveBeenCalledTimes(2);
    expect(mockSkipNextOperation).toHaveBeenCalledTimes(1);
  });

  it("should reconstruct from checkpoints (not re-run) when no summary is present", async () => {
    // In ReplaySucceededContext mode the controller must NOT fall back to
    // concurrent execution — doing so is what caused the replay hang (a
    // non-terminal child yields a never-resolving promise in this mode). With
    // no child checkpoints, the single item was never started in the live run,
    // so it is omitted rather than re-executed.
    const items = [{ id: "item-0", data: "data1", index: 0 }];
    const executor = vi.fn().mockResolvedValue("result");
    const entityId = "parent-step";

    mockExecutionContext.getStepData.mockImplementation((id: string) => {
      if (id === entityId) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
          ContextDetails: {},
        };
      }
      // No child checkpoints.
      return undefined;
    });
    mockParentContext.runInChildContext.mockResolvedValue("result");

    const result = await controller.executeItems(
      items,
      executor,
      mockParentContext,
      {},
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    expect(result.successCount).toBe(0);
    expect(result.totalCount).toBe(0);
    // Critically: the item is not re-executed, so no hang is possible.
    expect(mockParentContext.runInChildContext).not.toHaveBeenCalled();
  });

  it("should reconstruct from checkpoints when the summary is unparseable (no concurrent fallback)", async () => {
    const items = [{ id: "item-0", data: "data1", index: 0 }];
    const executor = vi.fn().mockResolvedValue("result");
    const entityId = "parent-step";

    mockExecutionContext.getStepData.mockReturnValue({
      Id: entityId,
      Type: OperationType.CONTEXT,
      StartTimestamp: new Date(),
      Status: OperationStatus.SUCCEEDED,
      ContextDetails: { Result: "invalid json" },
    });
    mockParentContext.runInChildContext.mockResolvedValue("result");

    const result = await controller.executeItems(
      items,
      executor,
      mockParentContext,
      {},
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    expect(result.successCount).toBe(1);
  });

  it("should use ExecutionMode for first-time execution", async () => {
    const items = [
      { id: "item-0", data: "data1", index: 0 },
      { id: "item-1", data: "data2", index: 1 },
    ];
    const executor = vi.fn().mockResolvedValue("result");

    mockParentContext.runInChildContext.mockResolvedValue("result");

    const result = await controller.executeItems(
      items,
      executor,
      mockParentContext,
      {},
      DurableExecutionMode.ExecutionMode,
    );

    expect(result.successCount).toBe(2);
    expect(mockParentContext.runInChildContext).toHaveBeenCalledTimes(2);
  });

  it("should handle non-Error thrown values during replay", async () => {
    const items = [{ id: "item-0", data: "data1", index: 0 }];
    const executor = vi.fn();
    const entityId = "parent-step";

    const initialResultSummary = JSON.stringify({
      type: "MapResult",
      totalCount: 1,
      successCount: 0,
      failureCount: 1,
      completionReason: "ALL_COMPLETED",
      status: "FAILED",
    });

    mockExecutionContext.getStepData.mockImplementation((id: string) => {
      if (id === entityId) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
          ContextDetails: { Result: initialResultSummary },
        };
      }
      if (id === `${entityId}-1`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.FAILED,
        };
      }
      return undefined;
    });

    mockParentContext.runInChildContext.mockRejectedValue("string error");

    const result = await controller.executeItems(
      items,
      executor,
      mockParentContext,
      {},
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    expect(result.failureCount).toBe(1);
    expect(result.failed()[0].error).toBeInstanceOf(Error);
    expect(result.failed()[0].error?.message).toBe("string error");
  });

  it("should reconstruct MIN_SUCCESSFUL_REACHED completion reason in replay", async () => {
    const items = [
      { id: "item-0", data: "data1", index: 0 },
      { id: "item-1", data: "data2", index: 1 },
      { id: "item-2", data: "data3", index: 2 },
    ];
    const executor = vi.fn();
    const entityId = "parent-step";

    const initialResultSummary = JSON.stringify({
      type: "MapResult",
      totalCount: 2,
      successCount: 2,
      failureCount: 0,
      completionReason: "MIN_SUCCESSFUL_REACHED",
      status: "SUCCEEDED",
    });

    mockExecutionContext.getStepData.mockImplementation((id: string) => {
      if (id === entityId) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
          ContextDetails: { Result: initialResultSummary },
        };
      }
      if (id === `${entityId}-1`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
          ContextDetails: { Result: "result1" },
        };
      }
      if (id === `${entityId}-2`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
          ContextDetails: { Result: "result2" },
        };
      }
      return undefined;
    });

    mockParentContext.runInChildContext
      .mockResolvedValueOnce("result1")
      .mockResolvedValueOnce("result2");

    const result = await controller.executeItems(
      items,
      executor,
      mockParentContext,
      { completionConfig: { minSuccessful: 2 } },
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    expect(result.completionReason).toBe("MIN_SUCCESSFUL_REACHED");
    expect(result.successCount).toBe(2);
    expect(result.totalCount).toBe(2);
  });

  it("should reconstruct FAILURE_TOLERANCE_EXCEEDED completion reason in replay with toleratedFailureCount", async () => {
    const items = [
      { id: "item-0", data: "data1", index: 0 },
      { id: "item-1", data: "data2", index: 1 },
      { id: "item-2", data: "data3", index: 2 },
    ];
    const executor = vi.fn();
    const entityId = "parent-step";

    const initialResultSummary = JSON.stringify({
      type: "MapResult",
      totalCount: 3,
      successCount: 1,
      failureCount: 2,
      completionReason: "FAILURE_TOLERANCE_EXCEEDED",
      status: "FAILED",
    });

    mockExecutionContext.getStepData.mockImplementation((id: string) => {
      if (id === entityId) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.FAILED,
          ContextDetails: { Result: initialResultSummary },
        };
      }
      if (id === `${entityId}-1`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
          ContextDetails: { Result: "result1" },
        };
      }
      if (id === `${entityId}-2`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.FAILED,
        };
      }
      if (id === `${entityId}-3`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.FAILED,
        };
      }
      return undefined;
    });

    mockParentContext.runInChildContext
      .mockResolvedValueOnce("result1")
      .mockRejectedValueOnce(new Error("error1"))
      .mockRejectedValueOnce(new Error("error2"));

    const result = await controller.executeItems(
      items,
      executor,
      mockParentContext,
      { completionConfig: { toleratedFailureCount: 1 } },
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    expect(result.completionReason).toBe("FAILURE_TOLERANCE_EXCEEDED");
    expect(result.successCount).toBe(1);
    expect(result.failureCount).toBe(2);
    expect(result.totalCount).toBe(3);
  });

  it("should reconstruct FAILURE_TOLERANCE_EXCEEDED completion reason in replay with toleratedFailurePercentage", async () => {
    const items = [
      { id: "item-0", data: "data1", index: 0 },
      { id: "item-1", data: "data2", index: 1 },
      { id: "item-2", data: "data3", index: 2 },
    ];
    const executor = vi.fn();
    const entityId = "parent-step";

    const initialResultSummary = JSON.stringify({
      type: "MapResult",
      totalCount: 3,
      successCount: 1,
      failureCount: 2,
      completionReason: "FAILURE_TOLERANCE_EXCEEDED",
      status: "FAILED",
    });

    mockExecutionContext.getStepData.mockImplementation((id: string) => {
      if (id === entityId) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.FAILED,
          ContextDetails: { Result: initialResultSummary },
        };
      }
      if (id === `${entityId}-1`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
          ContextDetails: { Result: "result1" },
        };
      }
      if (id === `${entityId}-2`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.FAILED,
        };
      }
      if (id === `${entityId}-3`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.FAILED,
        };
      }
      return undefined;
    });

    mockParentContext.runInChildContext
      .mockResolvedValueOnce("result1")
      .mockRejectedValueOnce(new Error("error1"))
      .mockRejectedValueOnce(new Error("error2"));

    const result = await controller.executeItems(
      items,
      executor,
      mockParentContext,
      { completionConfig: { toleratedFailurePercentage: 40 } },
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    expect(result.completionReason).toBe("FAILURE_TOLERANCE_EXCEEDED");
    expect(result.successCount).toBe(1);
    expect(result.failureCount).toBe(2);
    expect(result.totalCount).toBe(3);
    // 2 failures out of 3 items = 66.67% > 40% tolerance
  });

  it("should reconstruct FAILURE_TOLERANCE_EXCEEDED completion reason in replay with fail-fast (no completion config)", async () => {
    const items = [
      { id: "item-0", data: "data1", index: 0 },
      { id: "item-1", data: "data2", index: 1 },
    ];
    const executor = vi.fn();
    const entityId = "parent-step";

    const initialResultSummary = JSON.stringify({
      type: "MapResult",
      totalCount: 1,
      successCount: 0,
      failureCount: 1,
      completionReason: "FAILURE_TOLERANCE_EXCEEDED",
      status: "FAILED",
    });

    mockExecutionContext.getStepData.mockImplementation((id: string) => {
      if (id === entityId) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.FAILED,
          ContextDetails: { Result: initialResultSummary },
        };
      }
      if (id === `${entityId}-1`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.FAILED,
        };
      }
      return undefined;
    });

    mockParentContext.runInChildContext.mockRejectedValueOnce(
      new Error("error1"),
    );

    const result = await controller.executeItems(
      items,
      executor,
      mockParentContext,
      {}, // No completion config - should fail fast
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    expect(result.completionReason).toBe("FAILURE_TOLERANCE_EXCEEDED");
    expect(result.successCount).toBe(0);
    expect(result.failureCount).toBe(1);
    expect(result.totalCount).toBe(1);
  });

  it("should reconstruct FAILURE_TOLERANCE_EXCEEDED completion reason in replay with empty completion config", async () => {
    const items = [
      { id: "item-0", data: "data1", index: 0 },
      { id: "item-1", data: "data2", index: 1 },
    ];
    const executor = vi.fn();
    const entityId = "parent-step";

    const initialResultSummary = JSON.stringify({
      type: "MapResult",
      totalCount: 1,
      successCount: 0,
      failureCount: 1,
      completionReason: "FAILURE_TOLERANCE_EXCEEDED",
      status: "FAILED",
    });

    mockExecutionContext.getStepData.mockImplementation((id: string) => {
      if (id === entityId) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.FAILED,
          ContextDetails: { Result: initialResultSummary },
        };
      }
      if (id === `${entityId}-1`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.FAILED,
        };
      }
      return undefined;
    });

    mockParentContext.runInChildContext.mockRejectedValueOnce(
      new Error("error1"),
    );

    const result = await controller.executeItems(
      items,
      executor,
      mockParentContext,
      { completionConfig: {} }, // Empty completion config - should fail fast
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    expect(result.completionReason).toBe("FAILURE_TOLERANCE_EXCEEDED");
    expect(result.successCount).toBe(0);
    expect(result.failureCount).toBe(1);
    expect(result.totalCount).toBe(1);
  });

  // Regression: GitHub issue #751.
  // Repro 1 — a summarized map/parallel (aggregate result > checkpoint limit)
  // with live in-flight items must replay to the SAME BatchResult shape the
  // live run observed. Previously replay dropped STARTED children, so a run
  // that observed totalCount:5 / startedCount:3 / indexes [0..4] replayed as
  // totalCount:2 / startedCount:0 / indexes [0,1].
  it("should replay a summarized batch that completed early with in-flight items, returning completed items only (issue #751 repro 1)", async () => {
    const items = [
      { id: "item-0", data: "d0", index: 0 },
      { id: "item-1", data: "d1", index: 1 },
      { id: "item-2", data: "d2", index: 2 },
      { id: "item-3", data: "d3", index: 3 },
      { id: "item-4", data: "d4", index: 4 },
    ];
    const executor = vi.fn();
    const entityId = "parent-step";

    // Envelope written by the default (composed) generator on the live run.
    const initialResultSummary = JSON.stringify({
      type: "MapResult",
      totalCount: 5,
      successCount: 2,
      failureCount: 0,
      completionReason: "MIN_SUCCESSFUL_REACHED",
      status: "SUCCEEDED",
    });

    mockExecutionContext.getStepData.mockImplementation((id: string) => {
      if (id === entityId) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
          ContextDetails: { Result: initialResultSummary },
        };
      }
      // Items 0 and 1 completed; items 2, 3, 4 were started and still in flight
      // (each wrote a START checkpoint before suspending on a wait).
      if (id === `${entityId}-1` || id === `${entityId}-2`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
        };
      }
      if (
        id === `${entityId}-3` ||
        id === `${entityId}-4` ||
        id === `${entityId}-5`
      ) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.STARTED,
        };
      }
      return undefined;
    });

    mockParentContext.runInChildContext
      .mockResolvedValueOnce("result0")
      .mockResolvedValueOnce("result1");

    const result = await controller.executeItems(
      items,
      executor,
      mockParentContext,
      { completionConfig: { minSuccessful: 2 } },
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    // Reconstruction returns only the completed items; in-flight (STARTED)
    // children are not rebuilt. The recorded completionReason carries the
    // outcome. totalCount reflects the completed items (2), not the live 5.
    expect(result.totalCount).toBe(2);
    expect(result.successCount).toBe(2);
    expect(result.startedCount).toBe(0);
    expect(result.all.map((i) => i.index)).toEqual([0, 1]);
    expect(result.completionReason).toBe("MIN_SUCCESSFUL_REACHED");
    // Only terminal children are re-driven; in-flight ones are not re-executed.
    expect(mockParentContext.runInChildContext).toHaveBeenCalledTimes(2);
  });

  // Repro 2 — a custom summaryGenerator whose output is not JSON with a numeric
  // totalCount. Previously this made replay fall back to concurrent execution
  // in ReplaySucceededContext mode, where a non-terminal child yields a
  // never-resolving promise and the batch could never settle (hang). Replay
  // must instead reconstruct from child checkpoints and complete.
  it("should not hang when the summary is a free-form custom string (issue #751 repro 2)", async () => {
    const items = [
      { id: "item-0", data: "d0", index: 0 },
      { id: "item-1", data: "d1", index: 1 },
      { id: "item-2", data: "d2", index: 2 },
    ];
    const executor = vi.fn();
    const entityId = "parent-step";

    // A legacy/free-form custom-generator payload (pre-fix): not JSON.
    const initialResultSummary = "processed 2/3 items";

    mockExecutionContext.getStepData.mockImplementation((id: string) => {
      if (id === entityId) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
          ContextDetails: { Result: initialResultSummary },
        };
      }
      // Items 0 and 2 completed; item 1 still in flight (non-terminal) — the
      // exact condition that previously hung the replay.
      if (id === `${entityId}-1` || id === `${entityId}-3`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
        };
      }
      if (id === `${entityId}-2`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.STARTED,
        };
      }
      return undefined;
    });

    mockParentContext.runInChildContext
      .mockResolvedValueOnce("result0")
      .mockResolvedValueOnce("result2");

    const result = await controller.executeItems(
      items,
      executor,
      mockParentContext,
      { maxConcurrency: 2, completionConfig: { minSuccessful: 2 } },
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    // Completes (no hang). The in-flight middle item is skipped, not rebuilt,
    // so the result holds the two completed items (indexes 0 and 2).
    expect(result.totalCount).toBe(2);
    expect(result.successCount).toBe(2);
    expect(result.startedCount).toBe(0);
    expect(result.all.map((i) => i.index)).toEqual([0, 2]);
    // No recorded completionReason in the free-form summary, so it is re-inferred.
    expect(result.completionReason).toBe("MIN_SUCCESSFUL_REACHED");
    expect(mockParentContext.runInChildContext).toHaveBeenCalledTimes(2);
  });

  it("ignores an unrecognised completionReason in the summary and re-infers it", async () => {
    const items = [
      { id: "item-0", data: "d0", index: 0 },
      { id: "item-1", data: "d1", index: 1 },
      { id: "item-2", data: "d2", index: 2 },
    ];
    const executor = vi.fn();
    const entityId = "parent-step";

    // A malformed / hand-authored summary carrying a bogus completionReason.
    // "constructor" is deliberate: it is a real Object.prototype key, so a `in`
    // check would wrongly accept it — validation must use hasOwnProperty.
    const initialResultSummary = JSON.stringify({
      type: "MapResult",
      totalCount: 3,
      successCount: 2,
      completionReason: "constructor",
    });

    mockExecutionContext.getStepData.mockImplementation((id: string) => {
      if (id === entityId) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
          ContextDetails: { Result: initialResultSummary },
        };
      }
      // Items 0 and 1 completed; item 2 never started.
      if (id === `${entityId}-1` || id === `${entityId}-2`) {
        return {
          Id: id,
          Type: OperationType.CONTEXT,
          StartTimestamp: new Date(),
          Status: OperationStatus.SUCCEEDED,
        };
      }
      return undefined;
    });

    mockParentContext.runInChildContext
      .mockResolvedValueOnce("result0")
      .mockResolvedValueOnce("result1");

    const result = await controller.executeItems(
      items,
      executor,
      mockParentContext,
      { completionConfig: { minSuccessful: 2 } },
      DurableExecutionMode.ReplaySucceededContext,
      entityId,
      mockExecutionContext,
    );

    // The bogus value must NOT leak into BatchResult; the reason is re-inferred
    // (2 successes reached minSuccessful while item 2 never completed).
    expect(result.completionReason).toBe("MIN_SUCCESSFUL_REACHED");
    expect(result.completionReason).not.toBe("constructor");
  });
});
