import { vi, describe, test, expect, beforeEach } from "vitest";
import {
  createDurableContext,
  DurableExecution,
} from "../../context/durable-context/durable-context";
import {
  ExecutionContext,
  DurableContext,
  DurableExecutionMode,
  DurableLogger,
} from "../../types";
import { TerminationManager } from "../../termination-manager/termination-manager";
import {
  OperationType,
  OperationStatus,
  OperationAction,
  CheckpointDurableExecutionRequest,
} from "../../types/wire";
import { hashId, getStepData } from "../../utils/step-id-utils/step-id-utils";
import { createDefaultLogger } from "../../utils/logger/default-logger";

describe("Run In Child Context Integration Tests", () => {
  let mockExecutionContext: ExecutionContext;
  let mockParentContext: any;
  let durableContext: DurableContext<DurableLogger>;
  let checkpointCalls: any[] = [];
  let mockDurableExecution: DurableExecution;

  beforeEach(() => {
    // Reset all mocks before each test to ensure isolation
    vi.resetAllMocks();

    checkpointCalls = [];

    // Clear singleton checkpoint handler

    mockDurableExecution = {
      checkpointManager: {
        checkpoint: vi.fn().mockImplementation((stepId: string, data: any) => {
          const checkpointData = {
            CheckpointToken: "mock-token",
            Updates: [data],
          };
          checkpointCalls.push({
            checkpointToken: "mock-token",
            data: checkpointData,
          });
          return Promise.resolve({ CheckpointToken: "mock-token" });
        }),
        force: vi.fn(),
        setTerminating: vi.fn(),
        hasPendingAncestorCompletion: vi.fn(),
        markAncestorFinished: vi.fn(),
        markOperationState: vi.fn(),
        markOperationAwaited: vi.fn(),
        waitForStatusChange: vi.fn().mockResolvedValue(undefined),
        waitForRetryTimer: vi.fn().mockResolvedValue(undefined),
        getOperationState: vi.fn(),
        getAllOperations: vi.fn().mockReturnValue([]),
      },
    } as any;

    mockExecutionContext = {
      durableExecutionClient: {
        getExecutionState: vi.fn().mockResolvedValue({}),
        checkpoint: vi
          .fn()
          .mockImplementation((data: CheckpointDurableExecutionRequest) => {
            const checkpointToken = data.CheckpointToken;
            checkpointCalls.push({ checkpointToken, data });
            return Promise.resolve({ CheckpointToken: "mock-token" });
          }),
      },
      _stepData: {},
      terminationManager: new TerminationManager(),
      durableExecutionArn: "mock-execution-arn",
      pendingCompletions: new Set<string>(),
      getStepData: vi.fn((stepId: string) => {
        return getStepData(mockExecutionContext._stepData, stepId);
      }),
      isOperationUpdatedBetweenInvocation: vi.fn().mockReturnValue(false),
      requestId: "mock-request-id",
      tenantId: undefined,
      getRemainingTimeMs: (): number => Infinity,
    } satisfies ExecutionContext;

    mockParentContext = { awsRequestId: "mock-request-id" };

    durableContext = createDurableContext(
      mockExecutionContext,
      mockParentContext,
      DurableExecutionMode.ExecutionMode,
      createDefaultLogger(),
      undefined,
      mockDurableExecution,
    );
  });

  test("should execute child context with child context", async () => {
    let capturedChildContext: DurableContext<DurableLogger> | undefined;

    const result = await durableContext.runInChildContext(
      "test-child-context",
      async (childContext) => {
        capturedChildContext = childContext;
        return "child-context-result";
      },
    );

    expect(result).toBe("child-context-result");
    expect(capturedChildContext).toBeDefined();

    // Verify that the child context has access to the lambda context
    expect(capturedChildContext!.lambdaContext).toBeDefined();
    expect(capturedChildContext!.lambdaContext.awsRequestId).toBe(
      "mock-request-id",
    );

    // The fire-and-forget optimization means we may only see the START checkpoint
    // in the test environment, but the functionality should work correctly
    expect(checkpointCalls.length).toBeGreaterThanOrEqual(1);
    expect(checkpointCalls[0].data.Updates[0].Action).toBe(
      OperationAction.START,
    );
    expect(checkpointCalls[0].data.Updates[0].Id).toBe("1");
    expect(checkpointCalls[0].data.Updates[0].Type).toBe(OperationType.CONTEXT);
    expect(checkpointCalls[0].data.Updates[0].Name).toBe("test-child-context");
  });

  test("should execute step without passing context", async () => {
    // Create a function that will capture any arguments passed to it
    const stepFn = vi.fn().mockImplementation(async () => {
      return "step-result";
    });

    const result = await durableContext.step("test-step", stepFn);

    // Allow time for fire-and-forget checkpoint to complete
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(result).toBe("step-result");
    // Check that the function was called with Telemetry
    expect(stepFn).toHaveBeenCalledWith(
      expect.objectContaining({
        logger: expect.any(Object),
      }),
    );

    // Step should create checkpoints (fire-and-forget START + SUCCEED)
    // Due to fire-and-forget nature and test timing, we verify at least START is captured
    expect(checkpointCalls.length).toBeGreaterThanOrEqual(1);

    // Verify START checkpoint is captured (this confirms our change is working)
    const startCheckpoint = checkpointCalls.find(
      (call) => call.data.Updates[0].Action === "START",
    );
    expect(startCheckpoint).toBeDefined();
    expect(startCheckpoint.data.Updates[0].Type).toBe(OperationType.STEP);
  });

  test("should checkpoint child context when configured", async () => {
    const result = await durableContext.runInChildContext(
      "test-child-context",
      async (_childContext) => {
        return "child-context-result";
      },
    );

    expect(result).toBe("child-context-result");

    // Child context should create at least START checkpoint (fire-and-forget optimization)
    expect(checkpointCalls.length).toBeGreaterThanOrEqual(1);
    expect(checkpointCalls[0].data.Updates[0].Action).toBe(
      OperationAction.START,
    );
  });

  test("should support nested child contexts with deterministic IDs", async () => {
    const stepIds: string[] = [];

    await durableContext.runInChildContext(
      "parent-child-context",
      async (parentCtx) => {
        // Verify parent context has lambda context
        expect(parentCtx.lambdaContext).toBeDefined();

        await parentCtx.step("parent-step", async () => {
          stepIds.push("parent-executed");
          return "parent-result";
        });

        await parentCtx.runInChildContext(
          "child-context-1",
          async (childCtx1) => {
            expect(childCtx1.lambdaContext).toBeDefined();
            await childCtx1.step("child1-step", async () => {
              stepIds.push("child1-executed");
              return "child1-result";
            });
          },
        );

        await parentCtx.runInChildContext(
          "child-context-2",
          async (childCtx2) => {
            expect(childCtx2.lambdaContext).toBeDefined();
            await childCtx2.step("child2-step", async () => {
              stepIds.push("child2-executed");
              return "child2-result";
            });

            await childCtx2.runInChildContext(
              "grandchild-context",
              async (grandchildCtx) => {
                expect(grandchildCtx.lambdaContext).toBeDefined();
                await grandchildCtx.step("grandchild-step", async () => {
                  stepIds.push("grandchild-executed");
                  return "grandchild-result";
                });
              },
            );
          },
        );
      },
    );

    // Verify all nested operations executed in correct order
    expect(stepIds).toEqual([
      "parent-executed",
      "child1-executed",
      "child2-executed",
      "grandchild-executed",
    ]);
  });

  describe("child operations preservation depth", () => {
    // Find the SUCCEED checkpoint for a context by name.
    const succeedFor = (name: string) =>
      checkpointCalls
        .map((c) => c.data.Updates[0])
        .find(
          (u: { Name?: string; Action?: string }) =>
            u?.Name === name && u?.Action === OperationAction.SUCCEED,
        ) as { ContextOptions?: unknown } | undefined;

    const runTopAndNested = async (
      ctx: DurableContext<DurableLogger>,
    ): Promise<void> => {
      await ctx.runInChildContext("top", async (topCtx) => {
        await topCtx.runInChildContext("nested", async () => "nested-result");
        return "top-result";
      });
      // Let any fire-and-forget SUCCEED checkpoints settle.
      await new Promise((resolve) => setTimeout(resolve, 10));
    };

    test("decrements per level: root budget 2 preserves the top level but not the nested one", async () => {
      // Root budget 2 => top-level context budget 1 (ReplayChildren set),
      // nested context budget 0 (not set). Mirrors childOperationsDepth = 1.
      const ctx = createDurableContext(
        mockExecutionContext,
        mockParentContext,
        DurableExecutionMode.ExecutionMode,
        createDefaultLogger(),
        undefined,
        mockDurableExecution,
        undefined, // parentId
        2, // preserveChildDepth (root budget)
      );

      await runTopAndNested(ctx);

      expect(succeedFor("top")?.ContextOptions).toEqual({
        ReplayChildren: true,
      });
      expect(succeedFor("nested")?.ContextOptions).toBeUndefined();
    });

    test("Infinity preserves every level", async () => {
      const ctx = createDurableContext(
        mockExecutionContext,
        mockParentContext,
        DurableExecutionMode.ExecutionMode,
        createDefaultLogger(),
        undefined,
        mockDurableExecution,
        undefined,
        Infinity,
      );

      await runTopAndNested(ctx);

      expect(succeedFor("top")?.ContextOptions).toEqual({
        ReplayChildren: true,
      });
      expect(succeedFor("nested")?.ContextOptions).toEqual({
        ReplayChildren: true,
      });
    });

    test("default (no budget) preserves nothing", async () => {
      // durableContext from beforeEach was created without a preserveChildDepth.
      await runTopAndNested(durableContext);

      expect(succeedFor("top")?.ContextOptions).toBeUndefined();
      expect(succeedFor("nested")?.ContextOptions).toBeUndefined();
    });

    test("promise combinators do not consume a depth level", async () => {
      // Root budget 2 => childOperationsDepth = 1. A public child context at
      // this depth would set ReplayChildren. A combinator has no children of
      // its own, so it must not.
      const ctx = createDurableContext(
        mockExecutionContext,
        mockParentContext,
        DurableExecutionMode.ExecutionMode,
        createDefaultLogger(),
        undefined,
        mockDurableExecution,
        undefined,
        2,
      );

      const a = ctx.step("a", async () => 1);
      await ctx.promise.race("race", [a]);
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(succeedFor("race")?.ContextOptions).toBeUndefined();
    });

    test("virtual (FLAT) contexts do not consume a depth level", async () => {
      // Root budget 2. A virtual middle context (map/parallel FLAT item) adds
      // no operation-tree node and re-parents its children onto the root, so it
      // must NOT consume a budget level. The real "inner" context is therefore
      // one real level below the root (budget 1) and preserves its children.
      // (If virtual layers consumed a level, inner would be budget 0 and its
      // children would NOT be preserved — the off-by-one this guards against.)
      const ctx = createDurableContext(
        mockExecutionContext,
        mockParentContext,
        DurableExecutionMode.ExecutionMode,
        createDefaultLogger(),
        undefined,
        mockDurableExecution,
        undefined,
        2,
      );

      await ctx.runInChildContext(
        "virtual-item",
        async (itemCtx) => {
          await itemCtx.runInChildContext("inner", async (innerCtx) => {
            await innerCtx.step("inner-step", async () => "s");
            return "inner-result";
          });
          return "item-result";
        },
        { virtualContext: true },
      );
      await new Promise((resolve) => setTimeout(resolve, 10));

      // The virtual middle context never checkpoints; the real "inner" one does
      // and, because the virtual layer was transparent, still has budget >= 1.
      expect(succeedFor("inner")?.ContextOptions).toEqual({
        ReplayChildren: true,
      });
    });
  });

  test("should support mixed step and child context operations", async () => {
    const operationOrder: string[] = [];

    await durableContext.runInChildContext(
      "parent-child-context",
      async (parentCtx) => {
        operationOrder.push("parent-child-context-start");

        await parentCtx.step("child-step", async () => {
          operationOrder.push("child-step");
          return "step-result";
        });

        await parentCtx.runInChildContext(
          "child-context",
          async (_childCtx) => {
            operationOrder.push("child-context");
            return "child-context-result";
          },
        );

        operationOrder.push("parent-child-context-end");
        return "parent-result";
      },
    );

    expect(operationOrder).toEqual([
      "parent-child-context-start",
      "child-step",
      "child-context",
      "parent-child-context-end",
    ]);
  });

  test("should handle adaptive mode with large payload", async () => {
    // Create a large payload (over 256KB)
    const largePayload = "x".repeat(300 * 1024); // 300KB string

    const result = await durableContext.runInChildContext(
      "test-large-child-context",
      async (_childContext) => {
        return largePayload;
      },
    );

    expect(result).toBe(largePayload);

    // Should create at least 1 checkpoint (START with fire-and-forget optimization)
    expect(checkpointCalls.length).toBeGreaterThanOrEqual(1);

    // First checkpoint should be START
    expect(checkpointCalls[0].data.Updates[0].Id).toBe("1");
    expect(checkpointCalls[0].data.Updates[0].Action).toBe(
      OperationAction.START,
    );
    expect(checkpointCalls[0].data.Updates[0].Type).toBe(OperationType.CONTEXT);
    expect(checkpointCalls[0].data.Updates[0].Name).toBe(
      "test-large-child-context",
    );
  });

  test("should re-execute on replay when ReplayChildren is true", async () => {
    const largePayload = "x".repeat(300 * 1024); // 300KB string
    let executionCount = 0;

    // Set up completed step data with ReplayChildren flag
    mockExecutionContext._stepData = {
      [hashId("1")]: {
        Id: "1",
        Type: OperationType.CONTEXT,
        Name: "test-replay-child-context",
        SubType: "RunInChildContext",
        StartTimestamp: new Date(),
        Status: OperationStatus.SUCCEEDED,
        ContextDetails: {
          Result: "[Large payload summary]",
          ReplayChildren: true, // This triggers re-execution
        },
      },
    };

    const result = await durableContext.runInChildContext(
      "test-replay-child-context",
      async (_childContext) => {
        executionCount++;
        return largePayload;
      },
    );

    expect(result).toBe(largePayload);
    expect(executionCount).toBe(1); // Should re-execute once
    expect(checkpointCalls.length).toBe(0); // No new checkpoints for completed context
  });
});
