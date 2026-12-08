import { describe, expect, it, vi } from "vitest";
import { createTestDurableContext } from "../../testing/create-test-durable-context";
import {
  DurableExecutionMode,
  DurableLogger,
  OperationSubType,
} from "../../types";
import { Operation, OperationStatus, OperationType } from "../../types/wire";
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
});
