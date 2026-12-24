import { describe, expect, it, vi } from "vitest";
import { createTestDurableContext } from "../../testing/create-test-durable-context";
import {
  DurableExecutionMode,
  OperationSubType,
  type ExecutionContext,
  type Operation,
} from "../../types";
import { OperationStatus, OperationType } from "../../types/wire";
import { hashId } from "../../utils/step-id-utils/step-id-utils";
import { runWithRootContext } from "../../utils/context-tracker/context-tracker";
import {
  CallbackExternalError,
  CallbackSubmitterError,
  CallbackTimeoutError,
} from "../../errors/durable-error/durable-error";
import { TerminationReason } from "../../termination-manager/types";
import type { Checkpoint } from "../../utils/checkpoint/checkpoint-helper";

function make(options?: Parameters<typeof createTestDurableContext>[0]) {
  const { context, executionContext, storage } =
    createTestDurableContext(options);
  const checkpoint = (context as unknown as { checkpoint: Checkpoint })
    .checkpoint;
  return { context, executionContext, storage, checkpoint };
}

type CheckpointCall = [
  string,
  { Action?: string; Type?: string; SubType?: string; Name?: string },
];

function checkpointCalls(checkpoint: Checkpoint): CheckpointCall[] {
  return (checkpoint.checkpoint as ReturnType<typeof vi.fn>).mock
    .calls as CheckpointCall[];
}

function startIds(checkpoint: Checkpoint): string[] {
  return checkpointCalls(checkpoint)
    .filter(([, data]) => data.Action === "START")
    .map(([id]) => id);
}

function operation(partial: Partial<Operation> & { Id: string }): Operation {
  return {
    Type: undefined,
    Status: undefined,
    StartTimestamp: new Date(),
    ...partial,
  };
}

function succeeded(
  id: string,
  partial: Omit<Partial<Operation>, "Id" | "Status">,
): Operation {
  return operation({
    ...partial,
    Id: hashId(id),
    Status: OperationStatus.SUCCEEDED,
  });
}

function failed(
  id: string,
  partial: Omit<Partial<Operation>, "Id" | "Status">,
): Operation {
  return operation({
    ...partial,
    Id: hashId(id),
    Status: OperationStatus.FAILED,
  });
}

function terminationSpy(executionContext: ExecutionContext) {
  return vi.spyOn(executionContext.terminationManager, "terminate");
}

function expectTerminationWithMessage(
  terminate: ReturnType<typeof terminationSpy>,
  text: string,
) {
  return vi.waitFor(() => {
    expect(terminate).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(text),
      }),
    );
  });
}

describe("explicit-ID operation execution", () => {
  it("runs a step under the supplied ID without advancing the counter", async () => {
    const { context, checkpoint } = make();

    await context._stepWithExplicitId(
      "task-step",
      "step",
      async () => "result",
    );
    await context.step("normal", async () => "normal");

    expect(startIds(checkpoint)).toEqual(["task-step", "1"]);
  });

  it("runs a wait under the supplied ID without advancing the counter", async () => {
    const { context, checkpoint } = make();

    await context._waitWithExplicitId("task-wait", "wait", { seconds: 1 });
    await context.step("normal", async () => "normal");

    expect(startIds(checkpoint)).toEqual(["task-wait", "1"]);
  });

  it("runs an invoke under the supplied ID without advancing the counter", async () => {
    const { context, checkpoint } = make();

    // The in-memory checkpoint has no service response for the invoke, so the
    // handler throws after recording START.
    await expect(
      context._invokeWithExplicitId("task-invoke", "invoke", "function-id"),
    ).rejects.toThrow();
    await context.step("normal", async () => "normal");

    expect(startIds(checkpoint)).toEqual(["task-invoke", "1"]);
  });

  it("runs waitForCondition under the supplied ID without advancing the counter", async () => {
    const { context, checkpoint } = make();

    const result = await context._waitForConditionWithExplicitId(
      "task-condition",
      "condition",
      async () => 1,
      {
        initialState: 0,
        waitStrategy: () => ({ shouldContinue: false }),
      },
    );
    await context.step("normal", async () => "normal");

    expect(result).toBe(1);
    expect(startIds(checkpoint)).toEqual(["task-condition", "1"]);
  });

  it("runs a child context under the supplied ID without advancing the counter", async () => {
    const { context, checkpoint } = make();

    await context._runInChildContextWithExplicitId(
      "task-child",
      "child",
      async () => "result",
    );
    await context.step("normal", async () => "normal");

    expect(startIds(checkpoint)).toEqual(["task-child", "1"]);
  });

  it("runs createCallback under the supplied ID without advancing the counter", async () => {
    const { context, checkpoint } = make();

    const pending = context._createCallbackWithExplicitId(
      "task-callback",
      "callback",
    );
    pending.catch(() => {});

    await vi.waitFor(() => {
      expect(startIds(checkpoint)).toContain("task-callback");
    });
    await context.step("normal", async () => "normal");

    expect(startIds(checkpoint)).toEqual(
      expect.arrayContaining(["task-callback", "1"]),
    );
  });

  it("uses the supplied ID for a map container and native counter IDs for items", async () => {
    const { context, checkpoint } = make();

    const result = await context._mapWithExplicitId(
      "task-map",
      "map",
      [1, 2],
      async (childContext, item) => {
        await childContext.step("item-step", async () => item);
        return item * 10;
      },
    );
    await context.step("normal", async () => "normal");

    expect(result.all.map((item) => item.result)).toEqual([10, 20]);
    expect(startIds(checkpoint)).toEqual(
      expect.arrayContaining([
        "task-map",
        "task-map-1",
        "task-map-2",
        "task-map-1-1",
        "task-map-2-1",
        "1",
      ]),
    );
    const container = checkpointCalls(checkpoint).find(
      ([id, data]) => id === "task-map" && data.Action === "START",
    );
    expect(container?.[1]).toMatchObject({
      Type: OperationType.CONTEXT,
      SubType: OperationSubType.MAP,
    });
  });

  it("uses the supplied ID for a parallel container and native counter IDs for branches", async () => {
    const { context, checkpoint } = make();

    const result = await context._parallelWithExplicitId(
      "task-parallel",
      "parallel",
      [
        async (childContext) => {
          await childContext.step("branch-step", async () => 1);
          return 1;
        },
        async () => 2,
      ],
    );
    await context.step("normal", async () => "normal");

    expect(result.all.map((item) => item.result)).toEqual([1, 2]);
    expect(startIds(checkpoint)).toEqual(
      expect.arrayContaining([
        "task-parallel",
        "task-parallel-1",
        "task-parallel-2",
        "task-parallel-1-1",
        "1",
      ]),
    );
    const container = checkpointCalls(checkpoint).find(
      ([id, data]) => id === "task-parallel" && data.Action === "START",
    );
    expect(container?.[1]).toMatchObject({
      Type: OperationType.CONTEXT,
      SubType: OperationSubType.PARALLEL,
    });
  });

  it("uses the supplied ID for the waitForCallback context and native IDs for its children", async () => {
    const explicitId = "task-callback";
    const callbackId = `${explicitId}-1`;
    const { context, checkpoint } = make({
      existingOperations: [
        succeeded(callbackId, {
          Type: OperationType.CALLBACK,
          SubType: OperationSubType.CALLBACK,
          Name: undefined,
          CallbackDetails: { CallbackId: "callback-id", Result: "result" },
        }),
      ],
    });
    const submitter = vi.fn(async () => {});

    const result = await context._waitForCallbackWithExplicitId(
      explicitId,
      "task",
      submitter,
    );
    await context.step("normal", async () => "normal");

    expect(result).toBe("result");
    expect(submitter).toHaveBeenCalledWith("callback-id", expect.anything());
    expect(startIds(checkpoint)).toEqual(
      expect.arrayContaining([explicitId, `${explicitId}-2`, "1"]),
    );
    const calls = checkpointCalls(checkpoint);
    expect(
      calls.find(([id, data]) => id === explicitId && data.Action === "START"),
    ).toEqual([
      explicitId,
      expect.objectContaining({
        Type: OperationType.CONTEXT,
        SubType: OperationSubType.WAIT_FOR_CALLBACK,
        Name: "task",
      }),
    ]);
    // The callback operation replays from the existing checkpoint, so it has
    // no START call. It is a native CALLBACK operation, not a context level.
    expect(
      calls.find(
        ([id, data]) => id === `${explicitId}-1` && data.Action === "START",
      ),
    ).toBeUndefined();
    expect(
      calls.find(
        ([id, data]) => id === `${explicitId}-2` && data.Action === "START",
      ),
    ).toEqual([
      `${explicitId}-2`,
      expect.objectContaining({
        Type: OperationType.STEP,
        SubType: OperationSubType.STEP,
      }),
    ]);
    const contextStarts = calls.filter(
      ([, data]) =>
        data.Action === "START" && data.Type === OperationType.CONTEXT,
    );
    expect(
      contextStarts.map(([id, data]) => ({ id, subType: data.SubType })),
    ).toEqual([
      { id: explicitId, subType: OperationSubType.WAIT_FOR_CALLBACK },
    ]);
  });

  it("supports the submitter-only waitForCallback overload", async () => {
    const explicitId = "task-callback";
    const callbackId = `${explicitId}-1`;
    const { context } = make({
      existingOperations: [
        succeeded(callbackId, {
          Type: OperationType.CALLBACK,
          SubType: OperationSubType.CALLBACK,
          Name: undefined,
          CallbackDetails: { CallbackId: "callback-id", Result: "result" },
        }),
      ],
    });
    const submitter = vi.fn(async () => {});

    const result = await context._waitForCallbackWithExplicitId(
      explicitId,
      submitter,
    );

    expect(result).toBe("result");
    expect(submitter).toHaveBeenCalledWith("callback-id", expect.anything());
  });

  it("uses an explicit ID as-is inside a prefixed child context", async () => {
    const { context, checkpoint } = make({ stepPrefix: "parent" });

    await context._stepWithExplicitId(
      "task-step",
      "step",
      async () => "result",
    );
    await context.step("normal", async () => "normal");

    expect(startIds(checkpoint)).toEqual(["task-step", "parent-1"]);
  });
});

describe("explicit-ID replay", () => {
  it("replays a step without running its body", async () => {
    const body = vi.fn(async () => "new");
    const { context } = make({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        succeeded("task-step", {
          Type: OperationType.STEP,
          SubType: OperationSubType.STEP,
          Name: "step",
          StepDetails: { Result: JSON.stringify("cached") },
        }),
      ],
    });

    const result = await context._stepWithExplicitId("task-step", "step", body);

    expect(result).toBe("cached");
    expect(body).not.toHaveBeenCalled();
  });

  it("replays a wait", async () => {
    const { context, checkpoint } = make({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        succeeded("task-wait", {
          Type: OperationType.WAIT,
          SubType: OperationSubType.WAIT,
          Name: "wait",
          WaitDetails: {},
        }),
      ],
    });

    await context._waitWithExplicitId("task-wait", "wait", { seconds: 1 });

    expect(startIds(checkpoint)).toEqual([]);
  });

  it("replays an invoke", async () => {
    const { context, checkpoint } = make({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        succeeded("task-invoke", {
          Type: OperationType.CHAINED_INVOKE,
          SubType: OperationSubType.CHAINED_INVOKE,
          Name: "invoke",
          ChainedInvokeDetails: { Result: JSON.stringify({ ok: true }) },
        }),
      ],
    });

    const result = await context._invokeWithExplicitId(
      "task-invoke",
      "invoke",
      "function-id",
    );

    expect(result).toEqual({ ok: true });
    expect(startIds(checkpoint)).toEqual([]);
  });

  it("replays waitForCondition without running its check", async () => {
    const check = vi.fn(async () => ({ count: 1 }));
    const { context, checkpoint } = make({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        succeeded("task-condition", {
          Type: OperationType.STEP,
          SubType: OperationSubType.WAIT_FOR_CONDITION,
          Name: "condition",
          StepDetails: { Result: JSON.stringify({ count: 2 }) },
        }),
      ],
    });

    const result = await context._waitForConditionWithExplicitId(
      "task-condition",
      "condition",
      check,
      {
        initialState: { count: 0 },
        waitStrategy: () => ({ shouldContinue: false }),
      },
    );

    expect(result).toEqual({ count: 2 });
    expect(check).not.toHaveBeenCalled();
    expect(startIds(checkpoint)).toEqual([]);
  });

  it("replays a child context without running its body", async () => {
    const fn = vi.fn(async () => "new");
    const { context, checkpoint } = make({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        succeeded("task-child", {
          Type: OperationType.CONTEXT,
          SubType: OperationSubType.RUN_IN_CHILD_CONTEXT,
          Name: "child",
          ContextDetails: { Result: JSON.stringify("cached") },
        }),
      ],
    });

    const result = await context._runInChildContextWithExplicitId(
      "task-child",
      "child",
      fn,
    );

    expect(result).toBe("cached");
    expect(fn).not.toHaveBeenCalled();
    expect(startIds(checkpoint)).toEqual([]);
  });

  it("replays a map container without running its map function", async () => {
    const mapFn = vi.fn(async () => "new");
    const { context, checkpoint } = make({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        succeeded("task-map", {
          Type: OperationType.CONTEXT,
          SubType: OperationSubType.MAP,
          Name: "map",
          ContextDetails: {
            Result: JSON.stringify({
              all: [{ index: 0, status: "SUCCEEDED", result: 1 }],
              completionReason: "ALL_COMPLETED",
            }),
          },
        }),
      ],
    });

    const result = await context._mapWithExplicitId(
      "task-map",
      "map",
      [1],
      mapFn,
    );

    expect(result.all[0]).toMatchObject({ result: 1, status: "SUCCEEDED" });
    expect(mapFn).not.toHaveBeenCalled();
    expect(startIds(checkpoint)).toEqual([]);
  });

  it("replays a parallel container without running its branches", async () => {
    const branch = vi.fn(async () => "new");
    const { context, checkpoint } = make({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        succeeded("task-parallel", {
          Type: OperationType.CONTEXT,
          SubType: OperationSubType.PARALLEL,
          Name: "parallel",
          ContextDetails: {
            Result: JSON.stringify({
              all: [{ index: 0, status: "SUCCEEDED", result: 2 }],
              completionReason: "ALL_COMPLETED",
            }),
          },
        }),
      ],
    });

    const result = await context._parallelWithExplicitId(
      "task-parallel",
      "parallel",
      [branch],
    );

    expect(result.all[0]).toMatchObject({ result: 2, status: "SUCCEEDED" });
    expect(branch).not.toHaveBeenCalled();
    expect(startIds(checkpoint)).toEqual([]);
  });

  it("replays a waitForCallback context without running its submitter", async () => {
    const submitter = vi.fn(async () => {});
    const { context, checkpoint } = make({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        succeeded("task-callback", {
          Type: OperationType.CONTEXT,
          SubType: OperationSubType.WAIT_FOR_CALLBACK,
          Name: "callback",
          ContextDetails: { Result: JSON.stringify("cached") },
        }),
      ],
    });

    const result = await context._waitForCallbackWithExplicitId(
      "task-callback",
      "callback",
      submitter,
    );

    expect(result).toBe("cached");
    expect(submitter).not.toHaveBeenCalled();
    expect(startIds(checkpoint)).toEqual([]);
  });

  it("replays a createCallback operation", async () => {
    const { context } = make({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        succeeded("task-callback", {
          Type: OperationType.CALLBACK,
          SubType: OperationSubType.CALLBACK,
          Name: "callback",
          CallbackDetails: { CallbackId: "callback-id", Result: "cached" },
        }),
      ],
    });

    const [promise, callbackId] = await context._createCallbackWithExplicitId(
      "task-callback",
      "callback",
    );

    expect(callbackId).toBe("callback-id");
    await expect(promise).resolves.toBe("cached");
  });

  it("leaves the counter untouched after each replayed operation", async () => {
    const cases: Array<{
      id: string;
      operation: Omit<Partial<Operation>, "Id" | "Status">;
      run: (context: ReturnType<typeof make>["context"]) => Promise<unknown>;
    }> = [
      {
        id: "task-step",
        operation: {
          Type: OperationType.STEP,
          SubType: OperationSubType.STEP,
          Name: "op",
          StepDetails: { Result: JSON.stringify("cached") },
        },
        run: (context) =>
          context._stepWithExplicitId("task-step", "op", async () => "new"),
      },
      {
        id: "task-wait",
        operation: {
          Type: OperationType.WAIT,
          SubType: OperationSubType.WAIT,
          Name: "op",
          WaitDetails: {},
        },
        run: (context) =>
          context._waitWithExplicitId("task-wait", "op", { seconds: 1 }),
      },
      {
        id: "task-invoke",
        operation: {
          Type: OperationType.CHAINED_INVOKE,
          SubType: OperationSubType.CHAINED_INVOKE,
          Name: "op",
          ChainedInvokeDetails: { Result: JSON.stringify("cached") },
        },
        run: (context) =>
          context._invokeWithExplicitId("task-invoke", "op", "function-id"),
      },
      {
        id: "task-condition",
        operation: {
          Type: OperationType.STEP,
          SubType: OperationSubType.WAIT_FOR_CONDITION,
          Name: "op",
          StepDetails: { Result: JSON.stringify("cached") },
        },
        run: (context) =>
          context._waitForConditionWithExplicitId(
            "task-condition",
            "op",
            async () => "new",
            {
              initialState: "initial",
              waitStrategy: () => ({ shouldContinue: false }),
            },
          ),
      },
      {
        id: "task-child",
        operation: {
          Type: OperationType.CONTEXT,
          SubType: OperationSubType.RUN_IN_CHILD_CONTEXT,
          Name: "op",
          ContextDetails: { Result: JSON.stringify("cached") },
        },
        run: (context) =>
          context._runInChildContextWithExplicitId(
            "task-child",
            "op",
            async () => "new",
          ),
      },
      {
        id: "task-map",
        operation: {
          Type: OperationType.CONTEXT,
          SubType: OperationSubType.MAP,
          Name: "op",
          ContextDetails: {
            Result: JSON.stringify({
              all: [{ index: 0, status: "SUCCEEDED", result: "cached" }],
              completionReason: "ALL_COMPLETED",
            }),
          },
        },
        run: (context) =>
          context._mapWithExplicitId("task-map", "op", [1], async () => "new"),
      },
      {
        id: "task-parallel",
        operation: {
          Type: OperationType.CONTEXT,
          SubType: OperationSubType.PARALLEL,
          Name: "op",
          ContextDetails: {
            Result: JSON.stringify({
              all: [{ index: 0, status: "SUCCEEDED", result: "cached" }],
              completionReason: "ALL_COMPLETED",
            }),
          },
        },
        run: (context) =>
          context._parallelWithExplicitId("task-parallel", "op", [
            async () => "new",
          ]),
      },
      {
        id: "task-callback",
        operation: {
          Type: OperationType.CONTEXT,
          SubType: OperationSubType.WAIT_FOR_CALLBACK,
          Name: "op",
          ContextDetails: { Result: JSON.stringify("cached") },
        },
        run: (context) =>
          context._waitForCallbackWithExplicitId(
            "task-callback",
            "op",
            async () => {},
          ),
      },
    ];

    for (const testCase of cases) {
      const { context, checkpoint } = make({
        durableExecutionMode: DurableExecutionMode.ReplayMode,
        existingOperations: [succeeded(testCase.id, testCase.operation)],
      });

      await testCase.run(context);
      await context.step("normal", async () => "normal");

      expect(startIds(checkpoint)).toEqual(["1"]);
    }
  });
});

describe("explicit-ID ordering", () => {
  it("returns stable results when operations finish in reverse order", async () => {
    let resolveFirst: (value: string) => void = () => {};
    let resolveSecond: (value: string) => void = () => {};
    const firstPromise = new Promise<string>((resolve) => {
      resolveFirst = resolve;
    });
    const secondPromise = new Promise<string>((resolve) => {
      resolveSecond = resolve;
    });
    const { context, checkpoint } = make();

    const firstResult = context._stepWithExplicitId(
      "task-first",
      "first",
      () => firstPromise,
    );
    const secondResult = context._stepWithExplicitId(
      "task-second",
      "second",
      () => secondPromise,
    );
    resolveSecond("second-result");
    resolveFirst("first-result");

    await expect(secondResult).resolves.toBe("second-result");
    await expect(firstResult).resolves.toBe("first-result");
    expect(startIds(checkpoint)).toEqual(
      expect.arrayContaining(["task-first", "task-second"]),
    );
  });

  it("replays in the opposite call order with the same results", async () => {
    const firstBody = vi.fn(async () => "new-first");
    const secondBody = vi.fn(async () => "new-second");
    const { context } = make({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        succeeded("task-first", {
          Type: OperationType.STEP,
          SubType: OperationSubType.STEP,
          Name: "first",
          StepDetails: { Result: JSON.stringify("first-result") },
        }),
        succeeded("task-second", {
          Type: OperationType.STEP,
          SubType: OperationSubType.STEP,
          Name: "second",
          StepDetails: { Result: JSON.stringify("second-result") },
        }),
      ],
    });

    const secondResult = await context._stepWithExplicitId(
      "task-second",
      "second",
      secondBody,
    );
    const firstResult = await context._stepWithExplicitId(
      "task-first",
      "first",
      firstBody,
    );

    expect(secondResult).toBe("second-result");
    expect(firstResult).toBe("first-result");
    expect(secondBody).not.toHaveBeenCalled();
    expect(firstBody).not.toHaveBeenCalled();
  });
});

describe("explicit-ID replay-mode checks", () => {
  it("keeps replay mode based on the explicit checkpoint, not the counter", async () => {
    const { context } = make({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        succeeded("task-step", {
          Type: OperationType.STEP,
          SubType: OperationSubType.STEP,
          Name: "step",
          StepDetails: { Result: JSON.stringify("cached") },
        }),
      ],
    });

    await context._stepWithExplicitId("task-step", "step", async () => "new");

    expect(
      (context as unknown as { durableExecutionMode: DurableExecutionMode })
        .durableExecutionMode,
    ).toBe(DurableExecutionMode.ReplayMode);
  });

  it("starts execution when the explicit checkpoint is absent even if the counter checkpoint exists", async () => {
    const body = vi.fn(async () => "new");
    const { context, checkpoint } = make({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        succeeded("1", {
          Type: OperationType.STEP,
          SubType: OperationSubType.STEP,
          Name: "counter-step",
          StepDetails: { Result: JSON.stringify("counter") },
        }),
      ],
    });

    const result = await context._stepWithExplicitId("task-step", "step", body);

    expect(result).toBe("new");
    expect(body).toHaveBeenCalled();
    expect(startIds(checkpoint)).toEqual(["task-step"]);
    expect(
      (context as unknown as { durableExecutionMode: DurableExecutionMode })
        .durableExecutionMode,
    ).toBe(DurableExecutionMode.ExecutionMode);
  });

  it("does not use the virtual-context child probe for an explicit ID", async () => {
    const { context, checkpoint } = make({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        succeeded("task-step-1", {
          Type: OperationType.STEP,
          SubType: OperationSubType.STEP,
          Name: "child",
          StepDetails: { Result: JSON.stringify("child") },
        }),
      ],
    });

    await context._stepWithExplicitId("task-step", "step", async () => "new");

    expect(startIds(checkpoint)).toEqual(["task-step"]);
    expect(
      (context as unknown as { durableExecutionMode: DurableExecutionMode })
        .durableExecutionMode,
    ).toBe(DurableExecutionMode.ExecutionMode);
  });
});

describe("explicit-ID replay consistency", () => {
  const nameMismatchCases: Array<{
    name: string;
    checkpoint: Operation;
    run: (context: ReturnType<typeof make>["context"]) => unknown;
  }> = [
    {
      name: "step",
      checkpoint: succeeded("task-step", {
        Type: OperationType.STEP,
        SubType: OperationSubType.STEP,
        Name: "original",
        StepDetails: { Result: JSON.stringify("cached") },
      }),
      run: (context) =>
        context._stepWithExplicitId("task-step", "changed", async () => "new"),
    },
    {
      name: "wait",
      checkpoint: succeeded("task-wait", {
        Type: OperationType.WAIT,
        SubType: OperationSubType.WAIT,
        Name: "original",
        WaitDetails: {},
      }),
      run: (context) =>
        context._waitWithExplicitId("task-wait", "changed", { seconds: 1 }),
    },
    {
      name: "invoke",
      checkpoint: succeeded("task-invoke", {
        Type: OperationType.CHAINED_INVOKE,
        SubType: OperationSubType.CHAINED_INVOKE,
        Name: "original",
        ChainedInvokeDetails: { Result: JSON.stringify({ ok: true }) },
      }),
      run: (context) =>
        context._invokeWithExplicitId("task-invoke", "changed", "function-id"),
    },
    {
      name: "waitForCondition",
      checkpoint: succeeded("task-condition", {
        Type: OperationType.STEP,
        SubType: OperationSubType.WAIT_FOR_CONDITION,
        Name: "original",
        StepDetails: { Result: JSON.stringify({ count: 2 }) },
      }),
      run: (context) =>
        context._waitForConditionWithExplicitId(
          "task-condition",
          "changed",
          async () => ({ count: 1 }),
          {
            initialState: { count: 0 },
            waitStrategy: () => ({ shouldContinue: false }),
          },
        ),
    },
    {
      name: "child context",
      checkpoint: succeeded("task-child", {
        Type: OperationType.CONTEXT,
        SubType: OperationSubType.RUN_IN_CHILD_CONTEXT,
        Name: "original",
        ContextDetails: { Result: JSON.stringify("cached") },
      }),
      run: (context) =>
        context._runInChildContextWithExplicitId(
          "task-child",
          "changed",
          async () => "new",
        ),
    },
    {
      name: "map",
      checkpoint: succeeded("task-map", {
        Type: OperationType.CONTEXT,
        SubType: OperationSubType.MAP,
        Name: "original",
        ContextDetails: {
          Result: JSON.stringify({
            all: [{ index: 0, status: "SUCCEEDED", result: 1 }],
            completionReason: "ALL_COMPLETED",
          }),
        },
      }),
      run: (context) =>
        context._mapWithExplicitId(
          "task-map",
          "changed",
          [1],
          async () => "new",
        ),
    },
    {
      name: "parallel",
      checkpoint: succeeded("task-parallel", {
        Type: OperationType.CONTEXT,
        SubType: OperationSubType.PARALLEL,
        Name: "original",
        ContextDetails: {
          Result: JSON.stringify({
            all: [{ index: 0, status: "SUCCEEDED", result: 1 }],
            completionReason: "ALL_COMPLETED",
          }),
        },
      }),
      run: (context) =>
        context._parallelWithExplicitId("task-parallel", "changed", [
          async () => "new",
        ]),
    },
    {
      name: "callback",
      checkpoint: succeeded("task-callback", {
        Type: OperationType.CONTEXT,
        SubType: OperationSubType.WAIT_FOR_CALLBACK,
        Name: "original",
        ContextDetails: { Result: JSON.stringify("cached") },
      }),
      run: (context) =>
        context._waitForCallbackWithExplicitId(
          "task-callback",
          "changed",
          async () => {},
        ),
    },
    {
      name: "createCallback",
      checkpoint: succeeded("task-callback", {
        Type: OperationType.CALLBACK,
        SubType: OperationSubType.CALLBACK,
        Name: "original",
        CallbackDetails: { CallbackId: "callback-id", Result: "cached" },
      }),
      run: (context) =>
        context._createCallbackWithExplicitId("task-callback", "changed"),
    },
  ];

  it.each(nameMismatchCases)(
    "detects a name mismatch for $name",
    async ({ checkpoint, run }) => {
      const { context, executionContext } = make({
        durableExecutionMode: DurableExecutionMode.ReplayMode,
        existingOperations: [checkpoint],
      });
      const terminate = terminationSpy(executionContext);

      const result = run(context);
      void Promise.resolve(result).catch(() => {});

      await expectTerminationWithMessage(terminate, "Operation name mismatch");
    },
  );

  it("detects a step type mismatch", async () => {
    const { context, executionContext } = make({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        succeeded("task-step", {
          Type: OperationType.WAIT,
          SubType: OperationSubType.WAIT,
          Name: "step",
          WaitDetails: {},
        }),
      ],
    });
    const terminate = terminationSpy(executionContext);

    const result = context._stepWithExplicitId(
      "task-step",
      "step",
      async () => "new",
    );
    void Promise.resolve(result).catch(() => {});

    await expectTerminationWithMessage(terminate, "Operation type mismatch");
  });

  it("detects a step subtype mismatch", async () => {
    const { context, executionContext } = make({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        succeeded("task-step", {
          Type: OperationType.STEP,
          SubType: OperationSubType.WAIT,
          Name: "step",
          StepDetails: { Result: JSON.stringify("cached") },
        }),
      ],
    });
    const terminate = terminationSpy(executionContext);

    const result = context._stepWithExplicitId(
      "task-step",
      "step",
      async () => "new",
    );
    void Promise.resolve(result).catch(() => {});

    await expectTerminationWithMessage(terminate, "Operation subtype mismatch");
  });

  it("detects a waitForCondition type mismatch", async () => {
    const { context, executionContext } = make({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        succeeded("task-condition", {
          Type: OperationType.WAIT,
          SubType: OperationSubType.WAIT,
          Name: "condition",
          WaitDetails: {},
        }),
      ],
    });
    const terminate = terminationSpy(executionContext);

    const result = context._waitForConditionWithExplicitId(
      "task-condition",
      "condition",
      async () => ({ count: 1 }),
      {
        initialState: { count: 0 },
        waitStrategy: () => ({ shouldContinue: false }),
      },
    );
    void Promise.resolve(result).catch(() => {});

    await expectTerminationWithMessage(terminate, "Operation type mismatch");
  });

  it("detects a waitForCondition subtype mismatch", async () => {
    const { context, executionContext } = make({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        succeeded("task-condition", {
          Type: OperationType.STEP,
          SubType: OperationSubType.STEP,
          Name: "condition",
          StepDetails: { Result: JSON.stringify({ count: 2 }) },
        }),
      ],
    });
    const terminate = terminationSpy(executionContext);

    const result = context._waitForConditionWithExplicitId(
      "task-condition",
      "condition",
      async () => ({ count: 1 }),
      {
        initialState: { count: 0 },
        waitStrategy: () => ({ shouldContinue: false }),
      },
    );
    void Promise.resolve(result).catch(() => {});

    await expectTerminationWithMessage(terminate, "Operation subtype mismatch");
  });
});

describe("explicit-ID callback failures", () => {
  const failedCallback = (
    status: OperationStatus,
    errorType: string,
    errorMessage: string,
  ): Operation =>
    operation({
      Id: hashId("task-callback-1"),
      Type: OperationType.CALLBACK,
      SubType: OperationSubType.CALLBACK,
      Name: undefined,
      Status: status,
      CallbackDetails: {
        CallbackId: "callback-id",
        Error: { ErrorType: errorType, ErrorMessage: errorMessage },
      },
    });

  it("returns CallbackExternalError when the callback fails externally", async () => {
    const { context } = make({
      existingOperations: [
        failedCallback(
          OperationStatus.FAILED,
          "ExternalFailure",
          "external failure",
        ),
      ],
    });

    const result = context._waitForCallbackWithExplicitId(
      "task-callback",
      "task",
      async () => {},
    );

    await expect(result).rejects.toBeInstanceOf(CallbackExternalError);
  });

  it("returns CallbackTimeoutError when the callback times out", async () => {
    const { context } = make({
      existingOperations: [
        failedCallback(
          OperationStatus.TIMED_OUT,
          "CallbackTimeoutError",
          "callback timed out",
        ),
      ],
    });

    const result = context._waitForCallbackWithExplicitId(
      "task-callback",
      "task",
      async () => {},
    );

    await expect(result).rejects.toBeInstanceOf(CallbackTimeoutError);
  });

  it("returns CallbackSubmitterError when the submitter fails", async () => {
    const { context } = make({
      existingOperations: [
        operation({
          Id: hashId("task-callback-1"),
          Type: OperationType.CALLBACK,
          SubType: OperationSubType.CALLBACK,
          Name: undefined,
          Status: OperationStatus.STARTED,
          CallbackDetails: { CallbackId: "callback-id" },
        }),
      ],
    });

    const result = context._waitForCallbackWithExplicitId(
      "task-callback",
      "task",
      async () => {
        throw new Error("submitter failed");
      },
      { retryStrategy: () => ({ shouldRetry: false }) },
    );

    await expect(result).rejects.toBeInstanceOf(CallbackSubmitterError);
  });

  it.each([
    "CallbackExternalError",
    "CallbackTimeoutError",
    "CallbackSubmitterError",
  ])(
    "matches native error type when a failed waitForCallback context replays: %s",
    async (errorType) => {
      const run = async (explicit: boolean): Promise<string> => {
        const id = explicit ? "task-callback" : "1";
        const { context } = make({
          durableExecutionMode: DurableExecutionMode.ReplayMode,
          existingOperations: [
            failed(id, {
              Type: OperationType.CONTEXT,
              SubType: OperationSubType.WAIT_FOR_CALLBACK,
              Name: "task",
              ContextDetails: {
                Error: {
                  ErrorType: errorType,
                  ErrorMessage: "callback failed",
                },
              },
            }),
          ],
        });

        const result = explicit
          ? context._waitForCallbackWithExplicitId(
              "task-callback",
              "task",
              async () => {},
            )
          : context.waitForCallback("task", async () => {});
        try {
          await result;
          return "NO ERROR";
        } catch (error) {
          return (error as Error).constructor.name;
        }
      };

      expect(await run(true)).toBe(await run(false));
    },
  );

  it("terminates with SERDES_FAILED when the result deserializer fails", async () => {
    const { context, executionContext } = make({
      existingOperations: [
        succeeded("task-callback-1", {
          Type: OperationType.CALLBACK,
          SubType: OperationSubType.CALLBACK,
          Name: undefined,
          CallbackDetails: {
            CallbackId: "callback-id",
            Result: "raw-result",
          },
        }),
      ],
    });
    const terminate = terminationSpy(executionContext);

    const result = context._waitForCallbackWithExplicitId(
      "task-callback",
      "task",
      async () => {},
      {
        serdes: {
          deserialize: async () => {
            throw new Error("cannot deserialize");
          },
        },
      },
    );
    void Promise.resolve(result).catch(() => {});

    await vi.waitFor(() => {
      expect(terminate).toHaveBeenCalledWith(
        expect.objectContaining({ reason: TerminationReason.SERDES_FAILED }),
      );
    });
  });

  it("terminates with SERDES_FAILED for native waitForCallback too", async () => {
    const { context, executionContext } = make({
      existingOperations: [
        succeeded("1-1", {
          Type: OperationType.CALLBACK,
          SubType: OperationSubType.CALLBACK,
          Name: undefined,
          CallbackDetails: {
            CallbackId: "callback-id",
            Result: "raw-result",
          },
        }),
      ],
    });
    const terminate = terminationSpy(executionContext);

    const result = context.waitForCallback("task", async () => {}, {
      serdes: {
        deserialize: async () => {
          throw new Error("cannot deserialize");
        },
      },
    });
    void Promise.resolve(result).catch(() => {});

    await vi.waitFor(() => {
      expect(terminate).toHaveBeenCalledWith(
        expect.objectContaining({ reason: TerminationReason.SERDES_FAILED }),
      );
    });
  });

  it("terminates with SERDES_FAILED when a replayed result deserializer fails", async () => {
    const { context, executionContext } = make({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        succeeded("task-callback", {
          Type: OperationType.CONTEXT,
          SubType: OperationSubType.WAIT_FOR_CALLBACK,
          Name: "task",
          ContextDetails: { Result: JSON.stringify("raw-result") },
        }),
      ],
    });
    const terminate = terminationSpy(executionContext);

    const result = context._waitForCallbackWithExplicitId(
      "task-callback",
      "task",
      async () => {},
      {
        serdes: {
          deserialize: async () => {
            throw new Error("cannot deserialize");
          },
        },
      },
    );
    void Promise.resolve(result).catch(() => {});

    await vi.waitFor(() => {
      expect(terminate).toHaveBeenCalledWith(
        expect.objectContaining({ reason: TerminationReason.SERDES_FAILED }),
      );
    });
  });

  it("preserves a custom callback serdes result", async () => {
    const { context } = make({
      existingOperations: [
        succeeded("task-callback-1", {
          Type: OperationType.CALLBACK,
          SubType: OperationSubType.CALLBACK,
          Name: undefined,
          CallbackDetails: {
            CallbackId: "callback-id",
            Result: "2020-01-01T00:00:00.000Z",
          },
        }),
      ],
    });

    const result = await context._waitForCallbackWithExplicitId<Date>(
      "task-callback",
      "task",
      async () => {},
      {
        serdes: {
          deserialize: async (data) => new Date(data as string),
        },
      },
    );

    expect(result).toBeInstanceOf(Date);
    expect(result.toISOString()).toBe("2020-01-01T00:00:00.000Z");
  });

  it("uses the configured default callback deserializer", async () => {
    const { context } = make({
      existingOperations: [
        succeeded("task-callback-1", {
          Type: OperationType.CALLBACK,
          SubType: OperationSubType.CALLBACK,
          Name: undefined,
          CallbackDetails: {
            CallbackId: "callback-id",
            Result: "2020-01-01T00:00:00.000Z",
          },
        }),
      ],
    });
    context.configureSerdes({
      defaultCallbackDeserializer: {
        deserialize: async (data) => new Date(data as string),
      },
    });

    const result = await context._waitForCallbackWithExplicitId<Date>(
      "task-callback",
      "task",
      async () => {},
    );

    expect(result).toBeInstanceOf(Date);
    expect(result.toISOString()).toBe("2020-01-01T00:00:00.000Z");
  });
});

describe("explicit-ID replay state", () => {
  it("keeps an explicit-only context in replay mode and suppresses root logs", async () => {
    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      log: vi.fn(),
    };
    const { context } = make({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        succeeded("task-step", {
          Type: OperationType.STEP,
          SubType: OperationSubType.STEP,
          Name: "step",
          StepDetails: { Result: JSON.stringify("cached") },
        }),
      ],
    });
    context.configureLogger({ customLogger: log });

    await context._stepWithExplicitId("task-step", "step", async () => "new");
    runWithRootContext({ executionArn: "arn", requestId: "request" }, () =>
      context.logger.info("after replay"),
    );

    expect(log.info).not.toHaveBeenCalled();
    expect(
      (context as unknown as { durableExecutionMode: DurableExecutionMode })
        .durableExecutionMode,
    ).toBe(DurableExecutionMode.ReplayMode);
  });

  it("ends replay after a virtual explicit child context", async () => {
    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      log: vi.fn(),
    };
    const { context } = make({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        succeeded("task-child-1", {
          Type: OperationType.STEP,
          SubType: OperationSubType.STEP,
          Name: "inner",
          StepDetails: { Result: JSON.stringify("cached-inner") },
        }),
      ],
    });
    context.configureLogger({ customLogger: log });

    await context._runInChildContextWithExplicitId(
      "task-child",
      "child",
      async (child) => child.step("inner", async () => "new"),
      { virtualContext: true },
    );
    runWithRootContext({ executionArn: "arn", requestId: "request" }, () =>
      context.logger.info("after replay"),
    );

    expect(log.info).toHaveBeenCalledWith("after replay");
  });

  it("switches to execution mode for a new normal operation after a checkpointed explicit operation", async () => {
    const body = vi.fn(async () => "new");
    const { context } = make({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        succeeded("1", {
          Type: OperationType.STEP,
          SubType: OperationSubType.STEP,
          Name: "before",
          StepDetails: { Result: JSON.stringify("before") },
        }),
        succeeded("task-step", {
          Type: OperationType.STEP,
          SubType: OperationSubType.STEP,
          Name: "explicit",
          StepDetails: { Result: JSON.stringify("explicit") },
        }),
      ],
    });

    await context.step("before", async () => "new-before");
    await context._stepWithExplicitId(
      "task-step",
      "explicit",
      async () => "new-explicit",
    );
    const result = await context.step("after", body);

    expect(result).toBe("new");
    expect(body).toHaveBeenCalled();
    expect(
      (context as unknown as { durableExecutionMode: DurableExecutionMode })
        .durableExecutionMode,
    ).toBe(DurableExecutionMode.ExecutionMode);
  });

  it("does not change replay mode when an explicit operation follows a new normal operation", async () => {
    const { context } = make({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        succeeded("task-step", {
          Type: OperationType.STEP,
          SubType: OperationSubType.STEP,
          Name: "explicit",
          StepDetails: { Result: JSON.stringify("explicit") },
        }),
        succeeded("2", {
          Type: OperationType.STEP,
          SubType: OperationSubType.STEP,
          Name: "after",
          StepDetails: { Result: JSON.stringify("after") },
        }),
      ],
    });

    await context.step("new-before", async () => "new");
    expect(
      (context as unknown as { durableExecutionMode: DurableExecutionMode })
        .durableExecutionMode,
    ).toBe(DurableExecutionMode.ExecutionMode);

    const explicit = await context._stepWithExplicitId(
      "task-step",
      "explicit",
      async () => "new-explicit",
    );
    const after = await context.step("after", async () => "new-after");

    expect(explicit).toBe("explicit");
    expect(after).toBe("after");
  });
});

describe("explicit-ID state isolation", () => {
  it("keeps an in-flight explicit operation and a same-tick normal operation on their own IDs", async () => {
    const { context, checkpoint } = make();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const explicit = context._stepWithExplicitId(
      "task-step",
      "explicit",
      async () => {
        await gate;
        return "explicit";
      },
    );
    const normal = context.step("normal", async () => "normal");
    release();

    await expect(explicit).resolves.toBe("explicit");
    await expect(normal).resolves.toBe("normal");
    expect(startIds(checkpoint)).toEqual(["task-step", "1"]);
  });

  it("keeps an explicit call that starts after an await on its own ID", async () => {
    const { context, checkpoint } = make();

    const normal = context.step("normal", async () => "normal");
    const explicit = (async () => {
      await Promise.resolve();
      return context._stepWithExplicitId(
        "task-step",
        "explicit",
        async () => "explicit",
      );
    })();

    await expect(normal).resolves.toBe("normal");
    await expect(explicit).resolves.toBe("explicit");
    expect(startIds(checkpoint)).toEqual(["1", "task-step"]);
  });
});
