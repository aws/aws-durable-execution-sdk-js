import {
  vi,
  describe,
  it,
  expect,
  beforeEach,
  type Mocked,
  type MockedClass,
} from "vitest";
import { MessagePort } from "worker_threads";
import { serializeWorkerApiError } from "../../worker-api/worker-api-error";
import { CheckpointWorker } from "../checkpoint-worker";
import { WorkerServerApiHandler } from "../../worker-api/worker-server-api-handler";
import {
  WorkerCommand,
  WorkerCommandType,
  WorkerResponseType,
} from "../worker-message-types";
import { ApiType } from "../../worker-api/worker-api-types";
import {
  createCheckpointToken,
  createExecutionId,
  createInvocationId,
} from "../../utils/tagged-strings";
import { InvocationResult } from "../../storage/execution-manager";

// Mock external dependencies
vi.mock("worker_threads", () => ({
  workerData: {
    checkpointDelaySettings: 100,
  },
}));
vi.mock("../../worker-api/worker-server-api-handler");

const mockWorkerServerApiHandler = WorkerServerApiHandler as MockedClass<
  typeof WorkerServerApiHandler
>;

describe("CheckpointWorker", () => {
  let worker: CheckpointWorker;
  let mockMessagePort: Mocked<MessagePort>;
  let mockApiHandlerInstance: Mocked<WorkerServerApiHandler>;

  beforeEach(() => {
    vi.clearAllMocks();

    // Create mock MessagePort
    mockMessagePort = {
      on: vi.fn(),
      postMessage: vi.fn(),
    } as unknown as Mocked<MessagePort>;

    // Create mock WorkerServerApiHandler instance
    mockApiHandlerInstance = {
      performApiCall: vi.fn(),
    } as unknown as Mocked<WorkerServerApiHandler>;

    // Mock constructor to return our instance
    // biome-ignore lint/complexity/useArrowFunction: used with `new`, so it must be a constructible function
    mockWorkerServerApiHandler.mockImplementation(function () {
      return mockApiHandlerInstance;
    });

    worker = new CheckpointWorker(mockMessagePort);
  });

  describe("constructor", () => {
    it("should pass workerParams to WorkerServerApiHandler constructor", () => {
      // Constructor was already called in beforeEach, verify it was called with workerParams
      expect(mockWorkerServerApiHandler).toHaveBeenCalledWith({
        checkpointDelaySettings: 100,
      });
    });
  });

  describe("initialize", () => {
    it("should set up message handling on the message port", () => {
      worker.initialize();

      expect(mockMessagePort.on).toHaveBeenCalledWith(
        "message",
        expect.any(Function),
      );
    });
  });

  describe("message handling", () => {
    let messageHandler: (command: WorkerCommand) => void;

    beforeEach(() => {
      worker.initialize();
      messageHandler = mockMessagePort.on.mock.calls[0][1];
    });

    it("should delegate API call to WorkerServerApiHandler", () => {
      const command: WorkerCommand = {
        type: WorkerCommandType.API_REQUEST,
        data: {
          type: ApiType.UpdateCheckpointData,
          requestId: "test-request-123",
          params: {
            executionId: createExecutionId("exec-123"),
            operationId: "op-456",
            operationData: {},
          },
        },
      };

      const mockResponse = {};
      mockApiHandlerInstance.performApiCall.mockReturnValue(mockResponse);

      messageHandler(command);

      expect(mockApiHandlerInstance.performApiCall).toHaveBeenCalledWith(
        command.data,
      );
    });

    it("should send synchronous response immediately", () => {
      const command: WorkerCommand = {
        type: WorkerCommandType.API_REQUEST,
        data: {
          type: ApiType.UpdateCheckpointData,
          requestId: "test-request-123",
          params: {
            executionId: createExecutionId("exec-123"),
            operationId: "op-456",
            operationData: {},
          },
        },
      };

      const syncResponse = {};
      mockApiHandlerInstance.performApiCall.mockReturnValue(syncResponse);

      messageHandler(command);

      expect(mockMessagePort.postMessage).toHaveBeenCalledWith({
        type: WorkerResponseType.API_RESPONSE,
        data: {
          type: ApiType.UpdateCheckpointData,
          requestId: "test-request-123",
          response: syncResponse,
        },
      });
    });

    it("should handle promise response success", async () => {
      const command: WorkerCommand = {
        type: WorkerCommandType.API_REQUEST,
        data: {
          type: ApiType.CheckpointDurableExecutionState,
          requestId: "async-request-456",
          params: {
            DurableExecutionArn:
              "arn:aws:lambda:us-east-1:123456789012:function:test",
            CheckpointToken: "test-token",
          },
        },
      };

      const promiseResponse = Promise.resolve({
        CheckpointToken: "new-token",
        NewExecutionState: {
          Operations: [],
          NextMarker: undefined,
        },
      });
      mockApiHandlerInstance.performApiCall.mockReturnValue(promiseResponse);

      messageHandler(command);

      // Wait for promise to resolve
      await promiseResponse;

      expect(mockMessagePort.postMessage).toHaveBeenCalledWith({
        type: WorkerResponseType.API_RESPONSE,
        data: {
          type: ApiType.CheckpointDurableExecutionState,
          requestId: "async-request-456",
          response: {
            CheckpointToken: "new-token",
            NewExecutionState: {
              Operations: [],
              NextMarker: undefined,
            },
          },
        },
      });
    });

    it("should handle promise response rejection", async () => {
      const command: WorkerCommand = {
        type: WorkerCommandType.API_REQUEST,
        data: {
          type: ApiType.CheckpointDurableExecutionState,
          requestId: "async-error-789",
          params: {
            DurableExecutionArn:
              "arn:aws:lambda:us-east-1:123456789012:function:test",
            CheckpointToken: "test-token",
          },
        },
      };

      const rejectionError = new Error("Async operation failed");
      const promiseResponse = Promise.reject(rejectionError);
      mockApiHandlerInstance.performApiCall.mockReturnValue(promiseResponse);

      messageHandler(command);

      // Wait for promise to reject
      try {
        await promiseResponse;
      } catch {
        // Expected
      }

      // Give a tick for the promise handlers to execute
      await new Promise(setImmediate);

      expect(mockMessagePort.postMessage).toHaveBeenCalledWith({
        type: WorkerResponseType.API_RESPONSE,
        data: {
          type: ApiType.CheckpointDurableExecutionState,
          requestId: "async-error-789",
          // Errors cross the port as plain objects, so name and $metadata survive.
          error: serializeWorkerApiError(rejectionError),
        },
      });
    });

    it("should handle synchronous errors from API handler", () => {
      const command: WorkerCommand = {
        type: WorkerCommandType.API_REQUEST,
        data: {
          type: ApiType.UpdateCheckpointData,
          requestId: "error-request-999",
          params: {
            executionId: createExecutionId("exec-999"),
            operationId: "op-error",
            operationData: {},
          },
        },
      };

      const thrownError = new Error("Synchronous error occurred");
      mockApiHandlerInstance.performApiCall.mockImplementation(() => {
        throw thrownError;
      });

      messageHandler(command);

      expect(mockMessagePort.postMessage).toHaveBeenCalledWith({
        type: WorkerResponseType.API_RESPONSE,
        data: {
          requestId: "error-request-999",
          type: ApiType.UpdateCheckpointData,
          // Errors cross the port as plain objects, so name and $metadata survive.
          error: serializeWorkerApiError(thrownError),
        },
      });
    });

    it("should handle StartInvocation API with proper delegation", () => {
      const executionId = createExecutionId("exec-start-123");
      const invocationId = createInvocationId("inv-start-456");
      const command: WorkerCommand = {
        type: WorkerCommandType.API_REQUEST,
        data: {
          type: ApiType.StartInvocation,
          requestId: "start-request-123",
          params: {
            executionId,
            invocationId,
          },
        },
      };

      const mockInvocationResult: InvocationResult = {
        checkpointToken: createCheckpointToken("start-token"),
        executionId,
        operationEvents: [],
        invocationId,
        updatedOperationIds: [],
      };
      mockApiHandlerInstance.performApiCall.mockReturnValue(
        mockInvocationResult,
      );

      messageHandler(command);

      expect(mockApiHandlerInstance.performApiCall).toHaveBeenCalledWith(
        command.data,
      );
      expect(mockMessagePort.postMessage).toHaveBeenCalledWith({
        type: WorkerResponseType.API_RESPONSE,
        data: {
          type: ApiType.StartInvocation,
          requestId: "start-request-123",
          response: mockInvocationResult,
        },
      });
    });

    it("should handle CompleteInvocation API with proper delegation", () => {
      const command: WorkerCommand = {
        type: WorkerCommandType.API_REQUEST,
        data: {
          type: ApiType.CompleteInvocation,
          requestId: "complete-request-456",
          params: {
            executionId: createExecutionId("exec-complete-456"),
            invocationId: createInvocationId("inv-complete-789"),
            error: undefined,
          },
        },
      };

      const mockEvent = {
        Id: "event-123",
        Timestamp: new Date(),
        Type: "InvocationComplete",
      };
      mockApiHandlerInstance.performApiCall.mockReturnValue({
        event: mockEvent,
        hasDirtyOperations: false,
      });

      messageHandler(command);

      expect(mockApiHandlerInstance.performApiCall).toHaveBeenCalledWith(
        command.data,
      );
      expect(mockMessagePort.postMessage).toHaveBeenCalledWith({
        type: WorkerResponseType.API_RESPONSE,
        data: {
          type: ApiType.CompleteInvocation,
          requestId: "complete-request-456",
          response: {
            event: mockEvent,
            hasDirtyOperations: false,
          },
        },
      });
    });
  });

  describe("worker-order guarantees with zero-delay checkpoint", () => {
    let messageHandler: (command: WorkerCommand) => void;

    beforeEach(() => {
      worker.initialize();
      messageHandler = mockMessagePort.on.mock.calls[0][1];
    });

    it("checkpoint response is posted before the next message's response when delay is absent", () => {
      // Two back-to-back messages: CheckpointDurableExecutionState (no delay,
      // returns synchronously) then StartInvocation.
      // Because the checkpoint path is synchronous, its postMessage fires inside
      // the first message callback, before the second message is processed at all.
      const checkpointCommand: WorkerCommand = {
        type: WorkerCommandType.API_REQUEST,
        data: {
          type: ApiType.CheckpointDurableExecutionState,
          requestId: "ckpt-order-1",
          params: {
            DurableExecutionArn:
              "arn:aws:lambda:us-east-1:123456789012:function:test",
            CheckpointToken: "token-order-1",
          },
        },
      };
      const startInvocationCommand: WorkerCommand = {
        type: WorkerCommandType.API_REQUEST,
        data: {
          type: ApiType.StartInvocation,
          requestId: "start-order-2",
          params: {
            executionId: createExecutionId("exec-order"),
            invocationId: createInvocationId("inv-order"),
          },
        },
      };

      const checkpointResult = {
        CheckpointToken: "response-token",
        NewExecutionState: { Operations: [], NextMarker: undefined },
      };
      const startResult = {
        checkpointToken: createCheckpointToken("start-token"),
        executionId: createExecutionId("exec-order"),
        operationEvents: [],
        invocationId: createInvocationId("inv-order"),
        updatedOperationIds: [],
      };

      mockApiHandlerInstance.performApiCall
        .mockReturnValueOnce(checkpointResult) // synchronous (no delay)
        .mockReturnValueOnce(startResult); // synchronous

      messageHandler(checkpointCommand);
      messageHandler(startInvocationCommand);

      // postMessage should have been called twice, checkpoint first
      const calls = mockMessagePort.postMessage.mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls[0][0]).toMatchObject({
        data: {
          requestId: "ckpt-order-1",
          type: ApiType.CheckpointDurableExecutionState,
        },
      });
      expect(calls[1][0]).toMatchObject({
        data: { requestId: "start-order-2", type: ApiType.StartInvocation },
      });
    });

    it("error response from zero-delay checkpoint is posted synchronously before any subsequent message is processed", () => {
      // When performApiCall throws synchronously for a zero-delay checkpoint,
      // handleMessage catches the error and posts it before the message callback
      // returns.  A subsequent message processed afterward still gets its own
      // response in order.
      const checkpointCommand: WorkerCommand = {
        type: WorkerCommandType.API_REQUEST,
        data: {
          type: ApiType.CheckpointDurableExecutionState,
          requestId: "ckpt-err-1",
          params: {
            DurableExecutionArn:
              "arn:aws:lambda:us-east-1:123456789012:function:test",
            CheckpointToken: "token-err",
          },
        },
      };
      const startInvocationCommand: WorkerCommand = {
        type: WorkerCommandType.API_REQUEST,
        data: {
          type: ApiType.StartInvocation,
          requestId: "start-after-err-2",
          params: {
            executionId: createExecutionId("exec-err"),
            invocationId: createInvocationId("inv-err"),
          },
        },
      };

      const thrownError = new Error("Checkpoint failed");
      const startResult = {
        checkpointToken: createCheckpointToken("after-err-token"),
        executionId: createExecutionId("exec-err"),
        operationEvents: [],
        invocationId: createInvocationId("inv-err"),
        updatedOperationIds: [],
      };

      mockApiHandlerInstance.performApiCall
        .mockImplementationOnce(() => {
          throw thrownError;
        })
        .mockReturnValueOnce(startResult);

      messageHandler(checkpointCommand);
      messageHandler(startInvocationCommand);

      const calls = mockMessagePort.postMessage.mock.calls;
      expect(calls).toHaveLength(2);
      // Error posted first, synchronously
      expect(calls[0][0]).toMatchObject({
        data: {
          requestId: "ckpt-err-1",
          type: ApiType.CheckpointDurableExecutionState,
          error: serializeWorkerApiError(thrownError),
        },
      });
      // Follow-up request processed and responded to afterward
      expect(calls[1][0]).toMatchObject({
        data: { requestId: "start-after-err-2", type: ApiType.StartInvocation },
      });
    });
  });
});
