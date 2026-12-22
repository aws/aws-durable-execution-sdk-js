import { vi, describe, it, expect, beforeEach } from "vitest";
import { createTestCheckpointManager } from "../../testing/create-test-checkpoint-manager";
import { CheckpointManager } from "./checkpoint-manager";
import { DurableLogger, ExecutionContext, OperationSubType } from "../../types";
import { TerminationManager } from "../../termination-manager/termination-manager";
import {
  CheckpointDurableExecutionResponse,
  Operation,
  OperationStatus,
  OperationType,
} from "../../types/wire";
import { TEST_CONSTANTS } from "../../testing/test-constants";
import { getStepData } from "../step-id-utils/step-id-utils";
import { EventEmitter } from "events";
import { createDefaultLogger } from "../logger/default-logger";

describe("CheckpointManager - StepData Update", () => {
  let mockContext: ExecutionContext;
  let mockState: any;
  let checkpointHandler: CheckpointManager;
  let mockEmitter: EventEmitter;
  let mockLogger: DurableLogger;

  beforeEach(() => {
    mockEmitter = new EventEmitter();
    mockState = {
      checkpoint: vi.fn(),
    };

    const stepData = {
      "existing-step": {
        Id: "existing-step",
        Status: OperationStatus.STARTED,
        SubType: OperationSubType.STEP,
        Type: OperationType.STEP,
        StartTimestamp: new Date(),
      },
    };
    mockContext = {
      durableExecutionClient: mockState,
      _stepData: stepData,
      terminationManager: new TerminationManager(),
      durableExecutionArn:
        "arn:aws:durable-execution:us-east-1:123456789012:execution/test-execution",
      pendingCompletions: new Set<string>(),
      getStepData: vi.fn((stepId: string) => {
        return getStepData(stepData, stepId);
      }),
      isOperationUpdatedBetweenInvocation: vi.fn().mockReturnValue(false),
      requestId: "mock-request-id",
      tenantId: undefined,
      getRemainingTimeMs: (): number => Infinity,
    };

    mockLogger = createDefaultLogger(mockContext);

    checkpointHandler = createTestCheckpointManager(
      mockContext,
      TEST_CONSTANTS.CHECKPOINT_TOKEN,
      mockEmitter,
      mockLogger,
    );
  });

  it("should update stepData with operations from checkpoint response", async () => {
    // Arrange
    const newOperations: Operation[] = [
      {
        Id: "step-1",
        Status: OperationStatus.SUCCEEDED,
        SubType: OperationSubType.STEP,
        Type: OperationType.STEP,
        StartTimestamp: new Date(),
        Name: "test-step-1",
        StepDetails: {
          Result: "success-result",
          Attempt: 1,
        },
      },
      {
        Id: "step-2",
        Status: OperationStatus.FAILED,
        SubType: OperationSubType.STEP,
        Type: OperationType.STEP,
        StartTimestamp: new Date(),
        Name: "test-step-2",
        StepDetails: {
          Result: "error-message",
          Attempt: 2,
        },
      },
    ];

    const checkpointResponse: CheckpointDurableExecutionResponse = {
      CheckpointToken: "new-token",
      NewExecutionState: {
        Operations: newOperations,
      },
    };

    mockState.checkpoint.mockResolvedValue(checkpointResponse);

    // Act
    await checkpointHandler.checkpoint("test-step", {
      Action: "SUCCEED",
      SubType: OperationSubType.STEP,
      Type: OperationType.STEP,
    });

    // Assert
    expect(mockContext._stepData["step-1"]).toEqual(newOperations[0]);
    expect(mockContext._stepData["step-2"]).toEqual(newOperations[1]);
    expect(mockContext._stepData["existing-step"]).toBeDefined(); // Should preserve existing data
  });

  it("should update existing stepData entries when operations have same ID", async () => {
    // Arrange
    const updatedOperation: Operation = {
      Id: "existing-step",
      Status: OperationStatus.SUCCEEDED,
      SubType: OperationSubType.STEP,
      Type: OperationType.STEP,
      StartTimestamp: new Date(),
      Name: "updated-step",
      StepDetails: {
        Result: "final-result",
        Attempt: 1,
      },
    };

    const checkpointResponse: CheckpointDurableExecutionResponse = {
      CheckpointToken: "new-token",
      NewExecutionState: {
        Operations: [updatedOperation],
      },
    };

    mockState.checkpoint.mockResolvedValue(checkpointResponse);

    // Act
    await checkpointHandler.checkpoint("existing-step", {
      Action: "SUCCEED",
      SubType: OperationSubType.STEP,
      Type: OperationType.STEP,
    });

    // Assert
    expect(mockContext._stepData["existing-step"]).toEqual(updatedOperation);
    expect(mockContext._stepData["existing-step"].Status).toBe(
      OperationStatus.SUCCEEDED,
    );
    expect(mockContext._stepData["existing-step"].StepDetails?.Result).toBe(
      "final-result",
    );
  });

  it("does not count stepData keys for the debug log while logging is off", async () => {
    let keyReads = 0;
    const watched = new Proxy(mockContext._stepData, {
      ownKeys: (target) => {
        keyReads++;
        return Reflect.ownKeys(target);
      },
    });
    const manager = createTestCheckpointManager(
      { ...mockContext, _stepData: watched },
      TEST_CONSTANTS.CHECKPOINT_TOKEN,
      mockEmitter,
      mockLogger,
    );
    mockState.checkpoint.mockResolvedValue({
      CheckpointToken: "new-token",
      NewExecutionState: {
        Operations: [
          {
            Id: "step-1",
            Status: OperationStatus.SUCCEEDED,
            SubType: OperationSubType.STEP,
            Type: OperationType.STEP,
            StartTimestamp: new Date(),
          },
        ],
      },
    });

    await manager.checkpoint("step-1", {
      Action: "SUCCEED",
      SubType: OperationSubType.STEP,
      Type: OperationType.STEP,
    });

    expect(watched["step-1"]).toBeDefined();
    expect(keyReads).toBe(0);
  });

  describe("termination while a batch is in flight", () => {
    const deferCheckpoint = (): { respond: () => void } => {
      let respond: () => void = () => {};
      mockState.checkpoint.mockImplementation(
        () =>
          new Promise((resolve) => {
            respond = (): void => resolve({ CheckpointToken: "new-token" });
          }),
      );
      return { respond: (): void => respond() };
    };
    const settle = (): Promise<void> =>
      new Promise<void>((resolve) => setTimeout(resolve, 20));

    it("leaves the caller of an accepted checkpoint unresolved", async () => {
      const pending = deferCheckpoint();
      let resumed = false;
      void checkpointHandler
        .checkpoint("step-1", { Action: "START", Type: OperationType.STEP })
        .then(() => {
          resumed = true;
        });
      await settle();

      checkpointHandler.setTerminating();
      pending.respond();
      await settle();

      expect(resumed).toBe(false);
    });

    it("still answers the execution result checkpoint as sent", async () => {
      const pending = deferCheckpoint();
      const outcome = checkpointHandler.checkpointExecutionResult("exec", {
        Action: "SUCCEED",
        Type: OperationType.EXECUTION,
      });
      await settle();

      checkpointHandler.setTerminating();
      pending.respond();

      await expect(outcome).resolves.toBe("sent");
    });
  });

  it("should handle checkpoint response without newExecutionState", async () => {
    // Arrange
    const checkpointResponse: CheckpointDurableExecutionResponse = {
      CheckpointToken: "new-token",
      NewExecutionState: undefined, // No NewExecutionState
    };

    mockState.checkpoint.mockResolvedValue(checkpointResponse);
    const originalStepData = { ...mockContext._stepData };

    // Act
    await checkpointHandler.checkpoint("test-step", {
      Action: "SUCCEED",
      SubType: OperationSubType.STEP,
      Type: OperationType.STEP,
    });

    // Assert
    expect(mockContext._stepData).toEqual(originalStepData); // Should remain unchanged
  });

  it("should handle checkpoint response with empty operations array", async () => {
    // Arrange
    const checkpointResponse: CheckpointDurableExecutionResponse = {
      CheckpointToken: "new-token",
      NewExecutionState: {
        Operations: [],
      },
    };

    mockState.checkpoint.mockResolvedValue(checkpointResponse);
    const originalStepData = { ...mockContext._stepData };

    // Act
    await checkpointHandler.checkpoint("test-step", {
      Action: "SUCCEED",
      SubType: OperationSubType.STEP,
      Type: OperationType.STEP,
    });

    // Assert
    expect(mockContext._stepData).toEqual(originalStepData); // Should remain unchanged
  });

  it("should ignore operations without ID", async () => {
    // Arrange
    const operationsWithoutId: Operation[] = [
      {
        Id: undefined, // No Id field
        Status: OperationStatus.SUCCEEDED,
        SubType: OperationSubType.STEP,
        Type: OperationType.STEP,
        StartTimestamp: new Date(),
        Name: "no-id-step",
      },
      {
        Id: "valid-step",
        Status: OperationStatus.SUCCEEDED,
        SubType: OperationSubType.STEP,
        Type: OperationType.STEP,
        StartTimestamp: new Date(),
        Name: "valid-step",
      },
    ];

    const checkpointResponse: CheckpointDurableExecutionResponse = {
      CheckpointToken: "new-token",
      NewExecutionState: {
        Operations: operationsWithoutId,
      },
    };

    mockState.checkpoint.mockResolvedValue(checkpointResponse);

    // Act
    await checkpointHandler.checkpoint("test-step", {
      Action: "SUCCEED",
      SubType: OperationSubType.STEP,
      Type: OperationType.STEP,
    });

    // Assert
    expect(mockContext._stepData["valid-step"]).toEqual(operationsWithoutId[1]);
    expect(Object.keys(mockContext._stepData)).not.toContain(""); // No empty key should be added
    expect(Object.keys(mockContext._stepData)).not.toContain(undefined); // No undefined key
  });

  it("should handle batched checkpoint operations", async () => {
    // Arrange
    const batchOperations: Operation[] = [
      {
        Id: "batch-step-1",
        Status: OperationStatus.SUCCEEDED,
        SubType: OperationSubType.STEP,
        Type: OperationType.STEP,
        StartTimestamp: new Date(),
      },
      {
        Id: "batch-step-2",
        Status: OperationStatus.SUCCEEDED,
        SubType: OperationSubType.STEP,
        Type: OperationType.STEP,
        StartTimestamp: new Date(),
      },
    ];

    const checkpointResponse: CheckpointDurableExecutionResponse = {
      CheckpointToken: "new-token",
      NewExecutionState: {
        Operations: batchOperations,
      },
    };

    mockState.checkpoint.mockResolvedValue(checkpointResponse);

    // Act - Make multiple checkpoint calls that should be batched
    const promise1 = checkpointHandler.checkpoint("batch-step-1", {
      Action: "SUCCEED",
      SubType: OperationSubType.STEP,
      Type: OperationType.STEP,
    });

    const promise2 = checkpointHandler.checkpoint("batch-step-2", {
      Action: "SUCCEED",
      SubType: OperationSubType.STEP,
      Type: OperationType.STEP,
    });

    await Promise.all([promise1, promise2]);

    // Assert
    expect(mockState.checkpoint).toHaveBeenCalledTimes(1); // Should be batched into single call
    expect(mockContext._stepData["batch-step-1"]).toEqual(batchOperations[0]);
    expect(mockContext._stepData["batch-step-2"]).toEqual(batchOperations[1]);
  });
});
