import { describe, expect, it, vi } from "vitest";
import { createTestDurableContext } from "../../testing/create-test-durable-context";
import {
  DurableExecutionMode,
  OperationSubType,
  type Operation,
} from "../../types";
import { OperationStatus, OperationType } from "../../types/wire";
import { hashId } from "../../utils/step-id-utils/step-id-utils";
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

describe("explicit-ID operation execution", () => {
  it("runs a step under the supplied ID without advancing the counter", async () => {
    const { context, checkpoint } = make();

    await context._runWithExplicitId("task-step", () =>
      context.step("step", async () => "result"),
    );
    await context.step("normal", async () => "normal");

    expect(startIds(checkpoint)).toEqual(["task-step", "1"]);
  });

  it("runs a wait under the supplied ID without advancing the counter", async () => {
    const { context, checkpoint } = make();

    await context._runWithExplicitId("task-wait", () =>
      context.wait("wait", { seconds: 1 }),
    );
    await context.step("normal", async () => "normal");

    expect(startIds(checkpoint)).toEqual(["task-wait", "1"]);
  });

  it("runs an invoke under the supplied ID without advancing the counter", async () => {
    const { context, checkpoint } = make();

    // The in-memory checkpoint has no service response for the invoke, so the
    // handler throws after recording START.
    await expect(
      context._runWithExplicitId("task-invoke", () =>
        context.invoke("invoke", "function-id"),
      ),
    ).rejects.toThrow();
    await context.step("normal", async () => "normal");

    expect(startIds(checkpoint)).toEqual(["task-invoke", "1"]);
  });

  it("runs waitForCondition under the supplied ID without advancing the counter", async () => {
    const { context, checkpoint } = make();

    const result = await context._runWithExplicitId("task-condition", () =>
      context.waitForCondition("condition", async () => 1, {
        initialState: 0,
        waitStrategy: () => ({ shouldContinue: false }),
      }),
    );
    await context.step("normal", async () => "normal");

    expect(result).toBe(1);
    expect(startIds(checkpoint)).toEqual(["task-condition", "1"]);
  });

  it("runs a child context under the supplied ID without advancing the counter", async () => {
    const { context, checkpoint } = make();

    await context._runWithExplicitId("task-child", () =>
      context.runInChildContext("child", async () => "result"),
    );
    await context.step("normal", async () => "normal");

    expect(startIds(checkpoint)).toEqual(["task-child", "1"]);
  });

  it("runs createCallback under the supplied ID without advancing the counter", async () => {
    const { context, checkpoint } = make();

    const pending = context._runWithExplicitId("task-callback", () =>
      context.createCallback("callback"),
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

    const result = await context._runWithExplicitId("task-map", () =>
      context.map("map", [1, 2], async (childContext, item) => {
        await childContext.step("item-step", async () => item);
        return item * 10;
      }),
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

    const result = await context._runWithExplicitId("task-parallel", () =>
      context.parallel("parallel", [
        async (childContext) => {
          await childContext.step("branch-step", async () => 1);
          return 1;
        },
        async () => 2,
      ]),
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

  it("uses the supplied ID for the callback container and keeps the native inner shape", async () => {
    const explicitId = "task-callback";
    const innerCallbackId = `${explicitId}-1-1`;
    const { context, checkpoint } = make({
      existingOperations: [
        succeeded(innerCallbackId, {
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
      expect.arrayContaining([
        explicitId,
        `${explicitId}-1`,
        `${explicitId}-1-2`,
        "1",
      ]),
    );
    const calls = checkpointCalls(checkpoint);
    expect(
      calls.find(([id, data]) => id === explicitId && data.Action === "START"),
    ).toEqual([
      explicitId,
      expect.objectContaining({
        Type: OperationType.CONTEXT,
        SubType: OperationSubType.CALLBACK,
        Name: "task",
      }),
    ]);
    expect(
      calls.find(
        ([id, data]) => id === `${explicitId}-1` && data.Action === "START",
      ),
    ).toEqual([
      `${explicitId}-1`,
      expect.objectContaining({
        Type: OperationType.CONTEXT,
        SubType: OperationSubType.WAIT_FOR_CALLBACK,
        Name: "task",
      }),
    ]);
  });

  it("supports the submitter-only waitForCallback overload", async () => {
    const explicitId = "task-callback";
    const innerCallbackId = `${explicitId}-1-1`;
    const { context } = make({
      existingOperations: [
        succeeded(innerCallbackId, {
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

    await context._runWithExplicitId("task-step", () =>
      context.step("step", async () => "result"),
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

    const result = await context._runWithExplicitId("task-step", () =>
      context.step("step", body),
    );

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

    await context._runWithExplicitId("task-wait", () =>
      context.wait("wait", { seconds: 1 }),
    );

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

    const result = await context._runWithExplicitId("task-invoke", () =>
      context.invoke("invoke", "function-id"),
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

    const result = await context._runWithExplicitId("task-condition", () =>
      context.waitForCondition("condition", check, {
        initialState: { count: 0 },
        waitStrategy: () => ({ shouldContinue: false }),
      }),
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

    const result = await context._runWithExplicitId("task-child", () =>
      context.runInChildContext("child", fn),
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

    const result = await context._runWithExplicitId("task-map", () =>
      context.map("map", [1], mapFn),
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

    const result = await context._runWithExplicitId("task-parallel", () =>
      context.parallel("parallel", [branch]),
    );

    expect(result.all[0]).toMatchObject({ result: 2, status: "SUCCEEDED" });
    expect(branch).not.toHaveBeenCalled();
    expect(startIds(checkpoint)).toEqual([]);
  });

  it("replays a callback container without running its submitter", async () => {
    const submitter = vi.fn(async () => {});
    const { context, checkpoint } = make({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        succeeded("task-callback", {
          Type: OperationType.CONTEXT,
          SubType: OperationSubType.CALLBACK,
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

    const [promise, callbackId] = await context._runWithExplicitId(
      "task-callback",
      () => context.createCallback("callback"),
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
          context._runWithExplicitId("task-step", () =>
            context.step("op", async () => "new"),
          ),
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
          context._runWithExplicitId("task-wait", () =>
            context.wait("op", { seconds: 1 }),
          ),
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
          context._runWithExplicitId("task-invoke", () =>
            context.invoke("op", "function-id"),
          ),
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
          context._runWithExplicitId("task-condition", () =>
            context.waitForCondition("op", async () => "new", {
              initialState: "initial",
              waitStrategy: () => ({ shouldContinue: false }),
            }),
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
          context._runWithExplicitId("task-child", () =>
            context.runInChildContext("op", async () => "new"),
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
          context._runWithExplicitId("task-map", () =>
            context.map("op", [1], async () => "new"),
          ),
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
          context._runWithExplicitId("task-parallel", () =>
            context.parallel("op", [async () => "new"]),
          ),
      },
      {
        id: "task-callback",
        operation: {
          Type: OperationType.CONTEXT,
          SubType: OperationSubType.CALLBACK,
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

    const firstResult = context._runWithExplicitId("task-first", () =>
      context.step("first", () => firstPromise),
    );
    const secondResult = context._runWithExplicitId("task-second", () =>
      context.step("second", () => secondPromise),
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

    const secondResult = await context._runWithExplicitId("task-second", () =>
      context.step("second", secondBody),
    );
    const firstResult = await context._runWithExplicitId("task-first", () =>
      context.step("first", firstBody),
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

    await context._runWithExplicitId("task-step", () =>
      context.step("step", async () => "new"),
    );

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

    const result = await context._runWithExplicitId("task-step", () =>
      context.step("step", body),
    );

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

    await context._runWithExplicitId("task-step", () =>
      context.step("step", async () => "new"),
    );

    expect(startIds(checkpoint)).toEqual(["task-step"]);
    expect(
      (context as unknown as { durableExecutionMode: DurableExecutionMode })
        .durableExecutionMode,
    ).toBe(DurableExecutionMode.ExecutionMode);
  });
});
