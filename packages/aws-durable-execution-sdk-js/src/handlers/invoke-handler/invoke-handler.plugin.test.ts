import {
  vi,
  describe,
  it,
  expect,
  beforeEach,
  type Mocked,
  type MockedFunction,
  type Mock,
} from "vitest";
import { createInvokeHandler } from "./invoke-handler";
import { ExecutionContext } from "../../types";
import {
  OperationStatus,
  OperationType,
  type ErrorObject,
} from "../../types/wire";
import {
  InvokeError,
  DurableOperationError,
} from "../../errors/durable-error/durable-error";
import { Checkpoint } from "../../utils/checkpoint/checkpoint-helper";
import { DurableInstrumentationPlugin } from "../../types/plugin";
import { hashId } from "../../utils/step-id-utils/step-id-utils";

describe("InvokeHandler - plugin hooks", () => {
  let mockContext: ExecutionContext;
  let mockCheckpoint: Checkpoint;
  let mockCreateStepId: Mock;
  let mockPlugin: Mocked<DurableInstrumentationPlugin>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateStepId = vi.fn().mockReturnValue("test-step-1");
    mockCheckpoint = {
      checkpoint: vi.fn().mockResolvedValue(undefined),
      markOperationState: vi.fn(),
      markOperationAwaited: vi.fn(),
      waitForStatusChange: vi.fn().mockResolvedValue(undefined),
    } as any;
    mockContext = {
      getStepData: vi.fn().mockReturnValue(undefined),
      terminationManager: {
        terminate: vi.fn(),
        isTerminationRequested: vi.fn().mockReturnValue(false),
      },
      durableExecutionArn: "test-arn",
      isOperationUpdatedBetweenInvocation: vi.fn().mockReturnValue(false),
    } as any;
    mockPlugin = {
      onOperationStart: vi.fn(),
      onOperationEnd: vi.fn(),
      onOperationAttemptStart: vi.fn(),
      onOperationAttemptEnd: vi.fn(),
    };
  });

  it("should call onOperationEnd on replay succeeded", async () => {
    (mockContext.getStepData as Mock).mockReturnValue({
      Status: OperationStatus.SUCCEEDED,
      ChainedInvokeDetails: { Result: '{"result":"success"}' },
    });

    const handler = createInvokeHandler(
      mockContext,
      mockCheckpoint,
      mockCreateStepId,
      undefined,
      vi.fn(),
      mockPlugin,
    );

    await handler("test-function", { test: "data" });

    expect(mockPlugin.onOperationEnd).toHaveBeenCalledTimes(1);
    expect(mockPlugin.onOperationEnd).toHaveBeenCalledWith(
      expect.objectContaining({ isReplay: true }),
    );
  });

  it("should call onOperationStart and onOperationEnd on replay failed", async () => {
    (mockContext.getStepData as Mock).mockReturnValue({
      Status: OperationStatus.FAILED,
      ChainedInvokeDetails: {
        Error: { ErrorMessage: "invoke failed" },
      },
    });

    const handler = createInvokeHandler(
      mockContext,
      mockCheckpoint,
      mockCreateStepId,
      undefined,
      vi.fn(),
      mockPlugin,
    );

    await expect(handler("test-function", { test: "data" })).rejects.toThrow();

    expect(mockPlugin.onOperationStart).toHaveBeenCalledTimes(0);
    expect(mockPlugin.onOperationEnd).toHaveBeenCalledTimes(1);
    expect(mockPlugin.onOperationEnd).toHaveBeenCalledWith(
      expect.objectContaining({ isReplay: true }),
    );
  });

  it("calls onOperationStart before awaiting the START checkpoint", async () => {
    (mockContext.getStepData as Mock)
      .mockReturnValueOnce(undefined)
      .mockReturnValueOnce(undefined)
      .mockReturnValueOnce({
        Status: OperationStatus.SUCCEEDED,
        ChainedInvokeDetails: { Result: '{"result":"success"}' },
      });

    const handler = createInvokeHandler(
      mockContext,
      mockCheckpoint,
      mockCreateStepId,
      undefined,
      vi.fn(),
      mockPlugin,
    );

    await handler("test-function", { test: "data" });

    expect(mockPlugin.onOperationStart).toHaveBeenCalledTimes(1);
    expect(mockPlugin.onOperationStart).toHaveBeenCalledWith(
      expect.objectContaining({
        id: hashId("test-step-1"),
        type: OperationType.CHAINED_INVOKE,
        status: "STARTED",
        isReplay: false,
      }),
    );
    expect(
      (mockPlugin.onOperationStart as Mock).mock.invocationCallOrder[0],
    ).toBeLessThan(
      (mockCheckpoint.checkpoint as Mock).mock.invocationCallOrder[0],
    );
  });

  it("should call plugin hooks on phase 2 succeeded", async () => {
    (mockContext.getStepData as Mock)
      .mockReturnValueOnce(undefined) // phase 1: no existing step data → triggers checkpoint
      .mockReturnValueOnce(undefined) // phase 1: getStepData after checkpoint (for toOperationInfo)
      .mockReturnValueOnce({
        // phase 2: after waitForStatusChange
        Status: OperationStatus.SUCCEEDED,
        ChainedInvokeDetails: { Result: '{"result":"success"}' },
      });

    const handler = createInvokeHandler(
      mockContext,
      mockCheckpoint,
      mockCreateStepId,
      undefined,
      vi.fn(),
      mockPlugin,
    );

    await handler("test-function", { test: "data" });

    // Phase 1: onOperationStart (new invoke started)
    expect(mockPlugin.onOperationStart).toHaveBeenCalledTimes(1);
    expect(mockPlugin.onOperationStart).toHaveBeenCalledWith(
      expect.objectContaining({ isReplay: false }),
    );
    // Phase 2: onOperationEnd (invoke completed)
    expect(mockPlugin.onOperationEnd).toHaveBeenCalledTimes(1);
    expect(mockPlugin.onOperationEnd).toHaveBeenCalledWith(
      expect.objectContaining({ isReplay: false }),
    );
  });

  it("should call plugin hooks with error on phase 2 failed", async () => {
    (mockContext.getStepData as Mock)
      .mockReturnValueOnce(undefined) // phase 1: no existing step data → triggers checkpoint
      .mockReturnValueOnce(undefined) // phase 1: getStepData after checkpoint (for toOperationInfo)
      .mockReturnValueOnce({
        // phase 2: after waitForStatusChange
        Status: OperationStatus.FAILED,
        ChainedInvokeDetails: {
          Error: { ErrorMessage: "invoke failed" },
        },
      });

    const handler = createInvokeHandler(
      mockContext,
      mockCheckpoint,
      mockCreateStepId,
      undefined,
      vi.fn(),
      mockPlugin,
    );

    await expect(handler("test-function", { test: "data" })).rejects.toThrow();

    expect(mockPlugin.onOperationStart).toHaveBeenCalledTimes(1);
    expect(mockPlugin.onOperationStart).toHaveBeenCalledWith(
      expect.objectContaining({ isReplay: false }),
    );
    expect(mockPlugin.onOperationEnd).toHaveBeenCalledTimes(1);
    expect(mockPlugin.onOperationEnd).toHaveBeenCalledWith(
      expect.objectContaining({ isReplay: false, error: expect.any(Error) }),
    );
  });

  it.each([
    undefined,
    {},
    {
      ErrorType: undefined,
      ErrorMessage: undefined,
      ErrorData: undefined,
      StackTrace: undefined,
    },
    { ErrorType: "" },
    { StackTrace: [] },
    {
      ErrorType: "RemoteFailure",
      ErrorMessage: "remote failed",
      ErrorData: "detail",
      StackTrace: ["remote frame"],
    },
  ] satisfies Array<ErrorObject | undefined>)(
    "preserves backend error metadata in the live failure hook (%j) without changing the caller error",
    async (error) => {
      const failed = {
        Id: "backend-invoke",
        Type: "CHAINED_INVOKE",
        Name: "backend-name",
        Status: OperationStatus.FAILED,
        ChainedInvokeDetails: { Error: error },
      };
      const original = structuredClone(failed);
      (mockContext.getStepData as Mock)
        .mockReturnValueOnce(undefined)
        .mockReturnValueOnce(undefined)
        .mockReturnValue(failed);
      const handler = createInvokeHandler(
        mockContext,
        mockCheckpoint,
        mockCreateStepId,
        undefined,
        vi.fn(),
        mockPlugin,
      );
      const caught = await handler("test-function", {}).catch(
        (failure) => failure,
      );
      expect(caught).toBeInstanceOf(InvokeError);
      if (!(caught instanceof InvokeError)) throw caught;
      expect(caught.message).toBe(error?.ErrorMessage || "Invoke failed");
      expect(caught.errorData).toBe(error?.ErrorData);
      expect(mockPlugin.onOperationEnd).toHaveBeenCalledTimes(1);
      const info = (
        mockPlugin.onOperationEnd as MockedFunction<
          NonNullable<DurableInstrumentationPlugin["onOperationEnd"]>
        >
      ).mock.calls[0][0];
      expect(info).toMatchObject({
        id: "backend-invoke",
        name: "backend-name",
        type: "CHAINED_INVOKE",
        status: "FAILED",
        isReplay: false,
      });
      if (
        !error ||
        Object.values(error).every((value) => value === undefined)
      ) {
        expect(info.error).toBeUndefined();
      } else {
        expect(info.error).toBeInstanceOf(DurableOperationError);
        expect(info.error).toMatchObject({
          errorData: error.ErrorData,
          cause: expect.objectContaining({
            name: error.ErrorType || "Error",
            message: error.ErrorMessage || "",
            stack: error.StackTrace?.join("\n"),
          }),
        });
      }
      expect(failed).toEqual(original);
    },
  );

  it("should not throw when plugin hooks are undefined", async () => {
    (mockContext.getStepData as Mock).mockReturnValue({
      Status: OperationStatus.SUCCEEDED,
      ChainedInvokeDetails: { Result: '{"result":"success"}' },
    });

    const handler = createInvokeHandler(
      mockContext,
      mockCheckpoint,
      mockCreateStepId,
      undefined,
      vi.fn(),
      {},
    );

    const result = await handler("test-function", { test: "data" });
    expect(result).toEqual({ result: "success" });
  });
});
