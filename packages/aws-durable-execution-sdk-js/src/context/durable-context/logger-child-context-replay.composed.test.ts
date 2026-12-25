import { describe, expect, it, vi } from "vitest";
import { createTestDurableContext } from "../../testing/create-test-durable-context";
import {
  DurableExecutionMode,
  DurableLogger,
  OperationSubType,
} from "../../types";
import { NestingType } from "../../types/batch";
import type { Context } from "aws-lambda";
import {
  type CheckpointDurableExecutionResponse,
  type GetDurableExecutionStateResponse,
  Operation,
  OperationStatus,
  OperationType,
  type WireOperation,
} from "../../types/wire";
import type { DurableContext, DurableExecutionClient } from "../../types";
import { withDurableExecution } from "../../with-durable-execution";
import { DurableExecutionInvocationInputWithClient } from "../../utils/durable-execution-invocation-input/durable-execution-invocation-input";
import { hashId } from "../../utils/step-id-utils/step-id-utils";

/**
 * Logs in a child context that started in an earlier invocation and has not
 * finished (issue #1321). The earlier invocation logged every line before the
 * context's first unfinished operation, so this invocation must not log them
 * again. It logs only the lines after that point.
 */

const recordingLogger = (): DurableLogger & { lines: string[] } => {
  const lines: string[] = [];
  const record = (message: unknown): void => {
    lines.push(String(message));
  };
  return {
    lines,
    log: vi.fn(),
    info: vi.fn(record),
    warn: vi.fn(record),
    error: vi.fn(record),
    debug: vi.fn(record),
  };
};

const operation = (
  id: string,
  name: string,
  type: OperationType,
  subType: OperationSubType,
  status: OperationStatus,
  parentId?: string,
): Operation =>
  ({
    Id: hashId(id),
    ParentId: parentId ? hashId(parentId) : undefined,
    Type: type,
    SubType: subType,
    Name: name,
    StartTimestamp: new Date(),
    Status: status,
  }) as Operation;

const startedChild = (id: string, name: string, parentId?: string): Operation =>
  operation(
    id,
    name,
    OperationType.CONTEXT,
    OperationSubType.RUN_IN_CHILD_CONTEXT,
    OperationStatus.STARTED,
    parentId,
  );

const finishedWait = (id: string, name: string, parentId: string): Operation =>
  operation(
    id,
    name,
    OperationType.WAIT,
    OperationSubType.WAIT,
    OperationStatus.SUCCEEDED,
    parentId,
  );

const finishedStep = (id: string, name: string, parentId: string): Operation =>
  ({
    ...operation(
      id,
      name,
      OperationType.STEP,
      OperationSubType.STEP,
      OperationStatus.SUCCEEDED,
      parentId,
    ),
    StepDetails: { Result: JSON.stringify("done") },
  }) as Operation;

const callback = (
  id: string,
  name: string,
  status: OperationStatus,
): Operation =>
  ({
    ...operation(
      id,
      name,
      OperationType.CALLBACK,
      OperationSubType.CALLBACK,
      status,
    ),
    CallbackDetails: {
      CallbackId: "callback-1",
      ...(status === OperationStatus.SUCCEEDED && { Result: "yes" }),
    },
  }) as Operation;

const client: DurableExecutionClient = {
  getExecutionState: async (): Promise<GetDurableExecutionStateResponse> => ({
    Operations: [],
    NextMarker: undefined,
  }),
  checkpoint: async (): Promise<CheckpointDurableExecutionResponse> => ({
    CheckpointToken: "next-token",
    NewExecutionState: undefined,
  }),
};

/** Runs `handler` as a new execution, through the SDK's entry point. */
const runHandler = (
  handler: (event: unknown, context: DurableContext) => Promise<unknown>,
): Promise<unknown> =>
  withDurableExecution(handler)(
    new DurableExecutionInvocationInputWithClient(
      {
        DurableExecutionArn:
          "arn:aws:lambda:us-east-1:123456789012:function:logs:$LATEST",
        CheckpointToken: "token-1",
        InitialExecutionState: {
          Operations: [
            {
              Id: hashId("execution"),
              Type: OperationType.EXECUTION,
              Status: OperationStatus.STARTED,
              StartTimestamp: new Date().toISOString(),
              ExecutionDetails: { InputPayload: "{}" },
            } as unknown as WireOperation,
          ],
          NextMarker: "",
        },
      },
      client,
    ),
    {
      awsRequestId: "request-1",
      getRemainingTimeInMillis: () => 300_000,
    } as unknown as Context,
  );

describe("logger in a child context that resumes", () => {
  it("logs only the lines after the replayed operations of a started child context", async () => {
    // Context "1" started earlier and is still STARTED. Its wait "1-1"
    // finished since, which is why this invocation runs.
    const { context } = createTestDurableContext({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        operation(
          "1",
          "child",
          OperationType.CONTEXT,
          OperationSubType.RUN_IN_CHILD_CONTEXT,
          OperationStatus.STARTED,
        ),
        operation(
          "1-1",
          "pause",
          OperationType.WAIT,
          OperationSubType.WAIT,
          OperationStatus.SUCCEEDED,
          "1",
        ),
      ],
    });
    const logger = recordingLogger();
    context.configureLogger({ customLogger: logger });

    await context.runInChildContext("child", async (child) => {
      child.logger.info("before wait");
      await child.wait("pause", { seconds: 1 });
      child.logger.info("after wait");
    });

    expect(logger.lines).toEqual(["after wait"]);
  });

  it("logs each parallel branch's line before its wait once (issue #1321)", async () => {
    // The handler of the issue, resumed when both waits have finished. The
    // parallel and both branches are still STARTED.
    const existingOperations = [
      operation(
        "1",
        "fanout",
        OperationType.CONTEXT,
        OperationSubType.PARALLEL,
        OperationStatus.STARTED,
      ),
    ];
    for (const i of [0, 1]) {
      const branchId = `1-${i + 1}`;
      existingOperations.push(
        operation(
          branchId,
          `branch-${i}`,
          OperationType.CONTEXT,
          OperationSubType.PARALLEL_BRANCH,
          OperationStatus.STARTED,
          "1",
        ),
        operation(
          `${branchId}-1`,
          `wait-${i}`,
          OperationType.WAIT,
          OperationSubType.WAIT,
          OperationStatus.SUCCEEDED,
          branchId,
        ),
      );
    }
    const { context } = createTestDurableContext({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations,
    });
    const logger = recordingLogger();
    context.configureLogger({ customLogger: logger });

    await context.parallel(
      "fanout",
      [0, 1].map((i) => ({
        name: `branch-${i}`,
        func: async (branch): Promise<number> => {
          branch.logger.info(`BRANCH ${i} before wait`);
          await branch.wait(`wait-${i}`, { seconds: 1 });
          branch.logger.info(`BRANCH ${i} after wait`);
          return i;
        },
      })),
    );

    expect([...logger.lines].sort()).toEqual([
      "BRANCH 0 after wait",
      "BRANCH 1 after wait",
    ]);
  });

  it("logs a map item's line before its wait once", async () => {
    const { context } = createTestDurableContext({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        operation(
          "1",
          "items",
          OperationType.CONTEXT,
          OperationSubType.MAP,
          OperationStatus.STARTED,
        ),
        operation(
          "1-1",
          "map-item-0",
          OperationType.CONTEXT,
          OperationSubType.MAP_ITERATION,
          OperationStatus.STARTED,
          "1",
        ),
        operation(
          "1-1-1",
          "pause",
          OperationType.WAIT,
          OperationSubType.WAIT,
          OperationStatus.SUCCEEDED,
          "1-1",
        ),
      ],
    });
    const logger = recordingLogger();
    context.configureLogger({ customLogger: logger });

    await context.map("items", ["a"], async (item, value) => {
      item.logger.info(`${value} before wait`);
      await item.wait("pause", { seconds: 1 });
      item.logger.info(`${value} after wait`);
    });

    expect(logger.lines).toEqual(["a after wait"]);
  });

  it("logs a parent logger's line in a resumed child context only after the replayed operations", async () => {
    const { context } = createTestDurableContext({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        startedChild("1", "child"),
        finishedWait("1-1", "pause", "1"),
      ],
    });
    const logger = recordingLogger();
    context.configureLogger({ customLogger: logger });

    await context.runInChildContext("child", async (child) => {
      context.logger.info("parent logger before wait");
      await child.wait("pause", { seconds: 1 });
      context.logger.info("parent logger after wait");
    });

    expect(logger.lines).toEqual(["parent logger after wait"]);
  });

  it("logs a child logger's line after the child returns, while the root context runs", async () => {
    const logger = recordingLogger();

    await runHandler(async (_event, context) => {
      context.configureLogger({ customLogger: logger });
      let childLogger: DurableLogger | undefined;
      await context.runInChildContext("child", async (child) => {
        childLogger = child.logger;
        child.logger.info("in child");
      });
      childLogger?.info("child logger in root");
      return "done";
    });

    expect(logger.lines).toEqual(["in child", "child logger in root"]);
  });

  it("logs a child's line after it awaits its parent's callback that finished while suspended", async () => {
    // The parent's callback "1" finished between invocations. Child context
    // "2" ran its step "2-1" and waited for the callback.
    const { context, executionContext } = createTestDurableContext({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        callback("1", "approval", OperationStatus.SUCCEEDED),
        startedChild("2", "branch"),
        finishedStep("2-1", "prepare", "2"),
      ],
    });
    executionContext.isOperationUpdatedBetweenInvocation = (id): boolean =>
      id === hashId("1");
    const logger = recordingLogger();
    context.configureLogger({ customLogger: logger });

    const [approval] = await context.createCallback("approval");
    await context.runInChildContext("branch", async (branch) => {
      branch.logger.info("before prepare");
      await branch.step("prepare", async () => "done");
      const answer = await approval;
      branch.logger.info(`approved: ${answer}`);
    });

    expect(logger.lines).toEqual(["approved: yes"]);
  });

  it("logs a child's line after it awaits its parent's callback that finishes in this invocation", async () => {
    const { context, executionContext } = createTestDurableContext({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        callback("1", "approval", OperationStatus.STARTED),
        startedChild("2", "branch"),
        finishedStep("2-1", "prepare", "2"),
      ],
    });
    // The callback finishes while this invocation waits for it.
    const checkpoint = (
      context as unknown as {
        checkpoint: { waitForStatusChange: ReturnType<typeof vi.fn> };
      }
    ).checkpoint;
    checkpoint.waitForStatusChange.mockImplementation(async () => {
      executionContext._stepData[hashId("1")] = callback(
        "1",
        "approval",
        OperationStatus.SUCCEEDED,
      );
    });
    const logger = recordingLogger();
    context.configureLogger({ customLogger: logger });

    const [approval] = await context.createCallback("approval");
    await context.runInChildContext("branch", async (branch) => {
      branch.logger.info("before prepare");
      await branch.step("prepare", async () => "done");
      const answer = await approval;
      branch.logger.info(`approved: ${answer}`);
    });

    expect(logger.lines).toEqual(["approved: yes"]);
  });

  it("logs a child's line after it awaits its own wait that finished while suspended", async () => {
    // Child context "1" started wait "1-1", ran step "1-2", and waited for
    // the wait, which finished between invocations.
    const { context, executionContext } = createTestDurableContext({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        startedChild("1", "branch"),
        finishedWait("1-1", "timer", "1"),
        finishedStep("1-2", "work", "1"),
      ],
    });
    executionContext.isOperationUpdatedBetweenInvocation = (id): boolean =>
      id === hashId("1-1");
    const logger = recordingLogger();
    context.configureLogger({ customLogger: logger });

    await context.runInChildContext("branch", async (branch) => {
      branch.logger.info("before work");
      const timer = branch.wait("timer", { seconds: 5 });
      await branch.step("work", async () => "done");
      await timer;
      branch.logger.info("timer done");
    });

    expect(logger.lines).toEqual(["timer done"]);
  });

  it("logs a FLAT map item's line before its wait once", async () => {
    // A FLAT item has no record of its own. Its wait "1-1-1" shows that it
    // ran in an earlier invocation.
    const { context } = createTestDurableContext({
      durableExecutionMode: DurableExecutionMode.ReplayMode,
      existingOperations: [
        operation(
          "1",
          "items",
          OperationType.CONTEXT,
          OperationSubType.MAP,
          OperationStatus.STARTED,
        ),
        finishedWait("1-1-1", "pause", "1"),
      ],
    });
    const logger = recordingLogger();
    context.configureLogger({ customLogger: logger });

    await context.map(
      "items",
      ["a"],
      async (item, value) => {
        item.logger.info(`${value} before wait`);
        await item.wait("pause", { seconds: 1 });
        item.logger.info(`${value} after wait`);
      },
      { nesting: NestingType.FLAT },
    );

    expect(logger.lines).toEqual(["a after wait"]);
  });
});
