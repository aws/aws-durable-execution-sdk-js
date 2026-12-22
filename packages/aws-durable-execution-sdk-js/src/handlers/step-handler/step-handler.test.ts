import { vi, describe, it, expect, beforeEach, type Mock } from "vitest";
import { createStepHandler } from "./step-handler";
import {
  ExecutionContext,
  StepSemantics,
  OperationLifecycleState,
  OperationSubType,
  type RetryDecision,
} from "../../types";
import { OperationStatus, OperationType } from "../../types/wire";
import { Context } from "aws-lambda";
import { createDefaultLogger } from "../../utils/logger/default-logger";
import { Checkpoint } from "../../utils/checkpoint/checkpoint-helper";
import { hashId } from "../../utils/step-id-utils/step-id-utils";
import { StepInterruptedError } from "../../errors/step-errors/step-errors";

describe("Step Handler", () => {
  let mockContext: ExecutionContext;
  let mockCheckpoint: Checkpoint;
  let mockParentContext: Context;
  let createStepId: () => string;
  let stepIdCounter = 0;

  beforeEach(() => {
    vi.clearAllMocks();
    stepIdCounter = 0;

    mockContext = {
      getStepData: vi.fn().mockReturnValue(null),
      _stepData: {},
      durableExecutionArn: "test-arn",
      terminationManager: {
        terminate: vi.fn(),
        isTerminationRequested: vi.fn().mockReturnValue(false),
      },
    } as any;

    mockCheckpoint = {
      checkpoint: vi.fn().mockResolvedValue(undefined),
      markOperationState: vi.fn(),
      markOperationAwaited: vi.fn(),
      waitForRetryTimer: vi.fn().mockResolvedValue(undefined),
    } as any;

    mockParentContext = {
      getRemainingTimeInMillis: vi.fn().mockReturnValue(30000),
    } as any;

    createStepId = (): string => `step-${++stepIdCounter}`;
  });

  it("should execute step function with StepContext", async () => {
    const stepHandler = createStepHandler(
      mockContext,
      mockCheckpoint,
      mockParentContext,
      createStepId,
      createDefaultLogger(),
    );

    const stepFn = vi.fn().mockResolvedValue("step-result");

    const result = await stepHandler("test-step", stepFn);

    expect(result).toBe("step-result");
    expect(stepFn).toHaveBeenCalledTimes(1);
    expect(stepFn.mock.calls[0][0]).toHaveProperty("logger");
  });

  it("should expose attempt = 1 on the first execution", async () => {
    const stepHandler = createStepHandler(
      mockContext,
      mockCheckpoint,
      mockParentContext,
      createStepId,
      createDefaultLogger(),
    );

    const stepFn = vi.fn().mockResolvedValue("step-result");

    await stepHandler("test-step", stepFn);

    // Fresh execution: no prior checkpointed attempts -> attempt is 1 (1-based).
    expect(stepFn.mock.calls[0][0]).toHaveProperty("attempt", 1);
  });

  it("should expose attempt reflecting prior retries (1-based)", async () => {
    // Simulate a replay where the step has already been attempted twice
    // (StepDetails.Attempt counts prior attempts), so the current attempt is 3.
    const hashedStepId = hashId("step-1");
    (mockContext as any)._stepData[hashedStepId] = {
      Id: hashedStepId,
      StepDetails: { Attempt: 2 },
    };
    (mockContext.getStepData as Mock).mockReturnValue(
      (mockContext as any)._stepData[hashedStepId],
    );

    const stepHandler = createStepHandler(
      mockContext,
      mockCheckpoint,
      mockParentContext,
      createStepId,
      createDefaultLogger(),
    );

    const stepFn = vi.fn().mockResolvedValue("step-result");

    await stepHandler("test-step", stepFn);

    expect(stepFn.mock.calls[0][0]).toHaveProperty("attempt", 3);
  });

  it("should checkpoint at start and finish with AT_LEAST_ONCE_PER_RETRY semantics", async () => {
    const stepHandler = createStepHandler(
      mockContext,
      mockCheckpoint,
      mockParentContext,
      createStepId,
      createDefaultLogger(),
    );

    const stepFn = vi.fn().mockResolvedValue("step-result");

    await stepHandler("test-step", stepFn);

    expect(mockCheckpoint.checkpoint).toHaveBeenCalledTimes(2);
    expect(mockCheckpoint.checkpoint).toHaveBeenNthCalledWith(
      1,
      "step-1",
      expect.objectContaining({
        Action: "START",
        Type: "STEP",
      }),
    );
    expect(mockCheckpoint.checkpoint).toHaveBeenNthCalledWith(
      2,
      "step-1",
      expect.objectContaining({
        Action: "SUCCEED",
        Payload: JSON.stringify("step-result"),
      }),
    );
  });

  it("should checkpoint at start and finish with AT_MOST_ONCE_PER_RETRY semantics", async () => {
    const stepHandler = createStepHandler(
      mockContext,
      mockCheckpoint,
      mockParentContext,
      createStepId,
      createDefaultLogger(),
    );

    const stepFn = vi.fn().mockResolvedValue("step-result");

    await stepHandler("test-step", stepFn, {
      semantics: StepSemantics.AtMostOnce,
    });

    expect(mockCheckpoint.checkpoint).toHaveBeenCalledTimes(2);
  });

  describe("default semantics", () => {
    // AtMostOnce awaits START before the step runs, so a START that is never answered
    // shows which semantics the step used.
    const startNeverAnswered = (
      _id: string,
      data: { Action: string },
    ): Promise<void> =>
      data.Action === "START" ? new Promise<void>(() => {}) : Promise.resolve();
    const tick = (): Promise<void> =>
      new Promise<void>((resolve) => setTimeout(resolve, 50));
    const handlerWithDefault = (
      defaultSemantics?: StepSemantics,
    ): ReturnType<typeof createStepHandler> =>
      createStepHandler(
        mockContext,
        mockCheckpoint,
        mockParentContext,
        createStepId,
        createDefaultLogger(),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        defaultSemantics,
      );

    it("uses the given default when the step sets no semantics", async () => {
      (mockCheckpoint.checkpoint as Mock).mockImplementation(
        startNeverAnswered,
      );
      const stepFn = vi.fn().mockResolvedValue("step-result");

      void handlerWithDefault(StepSemantics.AtMostOnce)("test-step", stepFn);
      await tick();

      expect(stepFn).not.toHaveBeenCalled();
    });

    it("uses AtLeastOnce when no default is given", async () => {
      (mockCheckpoint.checkpoint as Mock).mockImplementation(
        startNeverAnswered,
      );
      const stepFn = vi.fn().mockResolvedValue("step-result");

      void handlerWithDefault()("test-step", stepFn);
      await tick();

      expect(stepFn).toHaveBeenCalledTimes(1);
    });

    it("lets the step's own semantics win over the default", async () => {
      (mockCheckpoint.checkpoint as Mock).mockImplementation(
        startNeverAnswered,
      );
      const stepFn = vi.fn().mockResolvedValue("step-result");

      void handlerWithDefault(StepSemantics.AtMostOnce)("test-step", stepFn, {
        semantics: StepSemantics.AtLeastOnce,
      });
      await tick();

      expect(stepFn).toHaveBeenCalledTimes(1);
    });
  });

  it("keeps the deprecated names equal to the new ones", () => {
    expect(StepSemantics.AtLeastOncePerRetry).toBe(StepSemantics.AtLeastOnce);
    expect(StepSemantics.AtMostOncePerRetry).toBe(StepSemantics.AtMostOnce);
  });

  describe("default retry strategy", () => {
    const handlerWithDefaults = (
      defaultRetryStrategy?: (
        error: Error,
        attemptCount: number,
      ) => RetryDecision,
      defaultSemantics?: StepSemantics,
    ): ReturnType<typeof createStepHandler> =>
      createStepHandler(
        mockContext,
        mockCheckpoint,
        mockParentContext,
        createStepId,
        createDefaultLogger(),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        defaultSemantics,
        defaultRetryStrategy,
      );

    it("uses the handler default when the step sets no retry strategy", async () => {
      const defaultRetryStrategy = vi
        .fn()
        .mockReturnValue({ shouldRetry: false });
      const stepFn = vi.fn().mockRejectedValue(new Error("boom"));

      await expect(
        handlerWithDefaults(defaultRetryStrategy)("test-step", stepFn),
      ).rejects.toThrow();

      expect(defaultRetryStrategy).toHaveBeenCalledTimes(1);
      expect(defaultRetryStrategy).toHaveBeenCalledWith(expect.any(Error), 1);
    });

    it("lets the step's own retry strategy win over the default", async () => {
      const defaultRetryStrategy = vi
        .fn()
        .mockReturnValue({ shouldRetry: false });
      const retryStrategy = vi.fn().mockReturnValue({ shouldRetry: false });
      const stepFn = vi.fn().mockRejectedValue(new Error("boom"));

      await expect(
        handlerWithDefaults(defaultRetryStrategy)("test-step", stepFn, {
          retryStrategy,
        }),
      ).rejects.toThrow();

      expect(retryStrategy).toHaveBeenCalledTimes(1);
      expect(defaultRetryStrategy).not.toHaveBeenCalled();
    });

    it("uses the SDK retry default when no strategy is configured", async () => {
      const stepFn = vi
        .fn()
        .mockRejectedValueOnce(new Error("boom"))
        .mockResolvedValueOnce("recovered");

      const result = await handlerWithDefaults()("test-step", stepFn);

      expect(result).toBe("recovered");
      expect(stepFn).toHaveBeenCalledTimes(2);
      expect(mockCheckpoint.checkpoint).toHaveBeenCalledWith(
        "step-1",
        expect.objectContaining({
          Action: "RETRY",
          StepOptions: {
            NextAttemptDelaySeconds: expect.any(Number),
          },
        }),
      );
      expect(mockCheckpoint.checkpoint).not.toHaveBeenCalledWith(
        "step-1",
        expect.objectContaining({ Action: "FAIL" }),
      );
    });

    it("falls back to the SDK default when a strategy returns no decision", async () => {
      const stepFn = vi
        .fn()
        .mockRejectedValueOnce(new Error("boom"))
        .mockResolvedValueOnce("recovered");

      const result = await handlerWithDefaults()("test-step", stepFn, {
        retryStrategy: () => undefined as unknown as RetryDecision,
      });

      expect(result).toBe("recovered");
      expect(stepFn).toHaveBeenCalledTimes(2);
    });

    it("uses the handler default for an interrupted AtMostOnce step", async () => {
      const hashedStepId = hashId("step-1");
      (mockContext.getStepData as Mock).mockReturnValue({
        Id: hashedStepId,
        Status: OperationStatus.STARTED,
        StepDetails: { Attempt: 0 },
      });
      const defaultRetryStrategy = vi
        .fn()
        .mockReturnValue({ shouldRetry: false });
      const stepFn = vi.fn().mockResolvedValue("never-runs");

      await expect(
        handlerWithDefaults(defaultRetryStrategy, StepSemantics.AtMostOnce)(
          "test-step",
          stepFn,
        ),
      ).rejects.toBeDefined();

      expect(defaultRetryStrategy).toHaveBeenCalledWith(
        expect.any(StepInterruptedError),
        1,
      );
      expect(stepFn).not.toHaveBeenCalled();
    });
  });

  describe("AT_LEAST_ONCE_ASYNC semantics", () => {
    // A checkpoint that the service never answers.
    const neverAnswered = (): Promise<void> => new Promise<void>(() => {});
    const pending = Symbol("pending");
    const settleOrPending = async <T>(
      promise: Promise<T>,
    ): Promise<T | typeof pending> => {
      // Lets the step run every await that does not wait for the service.
      const tick = new Promise<typeof pending>((resolve) =>
        setTimeout(() => resolve(pending), 50),
      );
      return Promise.race([promise, tick]);
    };

    it("returns the result before the SUCCEED checkpoint is answered", async () => {
      (mockCheckpoint.checkpoint as Mock).mockImplementation(neverAnswered);
      const stepHandler = createStepHandler(
        mockContext,
        mockCheckpoint,
        mockParentContext,
        createStepId,
        createDefaultLogger(),
      );

      const result = await settleOrPending(
        stepHandler("test-step", async () => "step-result", {
          semantics: StepSemantics.AtLeastOnceAsync,
        }),
      );

      expect(result).toBe("step-result");
      expect(mockCheckpoint.checkpoint).toHaveBeenNthCalledWith(
        1,
        "step-1",
        expect.objectContaining({ Action: "START" }),
      );
      expect(mockCheckpoint.checkpoint).toHaveBeenNthCalledWith(
        2,
        "step-1",
        expect.objectContaining({
          Action: "SUCCEED",
          Payload: JSON.stringify("step-result"),
        }),
        { awaited: false },
      );
    });

    it("waits for the SUCCEED checkpoint with AT_LEAST_ONCE_PER_RETRY", async () => {
      (mockCheckpoint.checkpoint as Mock).mockImplementation(
        (_id: string, data: { Action: string }) =>
          data.Action === "SUCCEED" ? neverAnswered() : Promise.resolve(),
      );
      const stepHandler = createStepHandler(
        mockContext,
        mockCheckpoint,
        mockParentContext,
        createStepId,
        createDefaultLogger(),
      );

      const result = await settleOrPending(
        stepHandler("test-step", async () => "step-result", {
          semantics: StepSemantics.AtLeastOnce,
        }),
      );

      expect(result).toBe(pending);
    });

    it("still waits for the FAIL checkpoint", async () => {
      (mockCheckpoint.checkpoint as Mock).mockImplementation(
        (_id: string, data: { Action: string }) =>
          data.Action === "FAIL" ? neverAnswered() : Promise.resolve(),
      );
      const stepHandler = createStepHandler(
        mockContext,
        mockCheckpoint,
        mockParentContext,
        createStepId,
        createDefaultLogger(),
      );

      const outcome = stepHandler(
        "test-step",
        async () => {
          throw new Error("boom");
        },
        {
          semantics: StepSemantics.AtLeastOnceAsync,
          retryStrategy: () => ({ shouldRetry: false }),
        },
      );
      outcome.catch(() => {});

      expect(await settleOrPending(outcome)).toBe(pending);
      expect(mockCheckpoint.checkpoint).toHaveBeenCalledWith(
        "step-1",
        expect.objectContaining({ Action: "FAIL" }),
      );
    });

    it("runs the step again on replay when the result was not saved", async () => {
      const hashedStepId = hashId("step-1");
      (mockContext.getStepData as Mock).mockReturnValue({
        Id: hashedStepId,
        Status: OperationStatus.STARTED,
        StepDetails: { Attempt: 0 },
      });
      const stepHandler = createStepHandler(
        mockContext,
        mockCheckpoint,
        mockParentContext,
        createStepId,
        createDefaultLogger(),
      );
      const stepFn = vi.fn().mockResolvedValue("step-result");

      const result = await stepHandler("test-step", stepFn, {
        semantics: StepSemantics.AtLeastOnceAsync,
      });

      expect(result).toBe("step-result");
      expect(stepFn).toHaveBeenCalledTimes(1);
    });

    it("reports SUCCEEDED to plugins before the service answers", async () => {
      (mockCheckpoint.checkpoint as Mock).mockImplementation(neverAnswered);
      const onOperationEnd = vi.fn();
      const stepHandler = createStepHandler(
        mockContext,
        mockCheckpoint,
        mockParentContext,
        createStepId,
        createDefaultLogger(),
        undefined,
        undefined,
        { onOperationEnd },
      );

      await settleOrPending(
        stepHandler("test-step", async () => "step-result", {
          semantics: StepSemantics.AtLeastOnceAsync,
        }),
      );

      expect(onOperationEnd).toHaveBeenCalledWith(
        expect.objectContaining({
          status: "SUCCEEDED",
          result: JSON.stringify("step-result"),
          startTimestamp: expect.any(Date),
          endTimestamp: expect.any(Date),
        }),
      );
    });
  });

  it("should return cached result for completed step", async () => {
    const stepId = "step-1";
    const hashedStepId = hashId(stepId);
    (mockContext as any)._stepData[hashedStepId] = {
      Id: hashedStepId,
      Status: OperationStatus.SUCCEEDED,
      StepDetails: {
        Result: JSON.stringify("cached-result"),
      },
    };

    (mockContext.getStepData as Mock).mockReturnValue(
      (mockContext as any)._stepData[hashedStepId],
    );

    const stepHandler = createStepHandler(
      mockContext,
      mockCheckpoint,
      mockParentContext,
      createStepId,
      createDefaultLogger(),
    );

    const stepFn = vi.fn().mockResolvedValue("new-result");

    const result = await stepHandler("test-step", stepFn);

    expect(result).toBe("cached-result");
    expect(stepFn).not.toHaveBeenCalled();
    expect(mockCheckpoint.checkpoint).not.toHaveBeenCalled();
    // The step counts as EXECUTING while its cached result is deserialized,
    // then COMPLETED.
    expect((mockCheckpoint.markOperationState as Mock).mock.calls).toEqual([
      [
        stepId,
        OperationLifecycleState.EXECUTING,
        {
          metadata: {
            stepId,
            type: OperationType.STEP,
            subType: OperationSubType.STEP,
            name: "test-step",
            parentId: undefined,
          },
        },
      ],
      [stepId, OperationLifecycleState.COMPLETED],
    ]);
  });

  it("should handle failed step", async () => {
    const stepId = "step-1";
    const hashedStepId = hashId(stepId);
    (mockContext as any)._stepData[hashedStepId] = {
      Id: hashedStepId,
      Status: OperationStatus.FAILED,
      StepDetails: {
        Error: {
          ErrorMessage: "Step failed",
          ErrorType: "Error",
        },
      },
    };

    (mockContext.getStepData as Mock).mockReturnValue(
      (mockContext as any)._stepData[hashedStepId],
    );

    const stepHandler = createStepHandler(
      mockContext,
      mockCheckpoint,
      mockParentContext,
      createStepId,
      createDefaultLogger(),
    );

    const stepFn = vi.fn().mockResolvedValue("result");

    await expect(stepHandler("test-step", stepFn)).rejects.toThrow(
      "Step failed",
    );
    expect(stepFn).not.toHaveBeenCalled();
  });

  it("should handle pending retry", async () => {
    const stepId = "step-1";
    const hashedStepId = hashId(stepId);
    const nextAttemptTime = new Date(Date.now() + 10000);

    let callCount = 0;
    (mockContext.getStepData as Mock).mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return {
          Id: hashedStepId,
          Status: OperationStatus.PENDING,
          StepDetails: {
            NextAttemptTimestamp: nextAttemptTime,
          },
        };
      } else {
        return {
          Id: hashedStepId,
          Status: OperationStatus.SUCCEEDED,
          StepDetails: {
            Result: JSON.stringify("retry-result"),
          },
        };
      }
    });

    const stepHandler = createStepHandler(
      mockContext,
      mockCheckpoint,
      mockParentContext,
      createStepId,
      createDefaultLogger(),
    );

    const stepFn = vi.fn().mockResolvedValue("retry-result");

    const result = await stepHandler("test-step", stepFn);

    expect(result).toBe("retry-result");
    expect(mockCheckpoint.markOperationState).toHaveBeenCalledWith(
      stepId,
      OperationLifecycleState.RETRY_WAITING,
      expect.objectContaining({
        endTimestamp: nextAttemptTime,
      }),
    );
    expect(mockCheckpoint.waitForRetryTimer).toHaveBeenCalledWith(stepId);
  });

  it("should track running operations", async () => {
    const stepHandler = createStepHandler(
      mockContext,
      mockCheckpoint,
      mockParentContext,
      createStepId,
      createDefaultLogger(),
    );

    const stepFn = vi.fn().mockResolvedValue("result");

    await stepHandler("test-step", stepFn);
  });

  it("should handle step without name", async () => {
    const stepHandler = createStepHandler(
      mockContext,
      mockCheckpoint,
      mockParentContext,
      createStepId,
      createDefaultLogger(),
    );

    const stepFn = vi.fn().mockResolvedValue("result");

    const result = await stepHandler(stepFn);

    expect(result).toBe("result");
    expect(stepFn).toHaveBeenCalled();
  });

  // Regression for https://github.com/aws/aws-durable-execution-sdk-js/pull/569 (issue #529).
  // When a step with AT_MOST_ONCE_PER_RETRY semantics is interrupted (e.g. Lambda timeout
  // before the step completes) and the user's retryStrategy returns shouldRetry: false,
  // the next replay enters the "interrupted-step" branch. This branch must:
  //   1. Pass `metadata` to markOperationState so the checkpoint manager doesn't crash
  //      with "metadata required on first call for <stepId>".
  //   2. Throw a StepError to the user (DurableOperationError contract), not
  //      StepInterruptedError. StepInterruptedError is an internal sentinel used as the
  //      input to retryStrategy; the cause chain preserves it for inspection.
  it("does not run an AtMostOnce step function when termination happens during START", async () => {
    let releaseStart: () => void = () => {};
    (mockCheckpoint.checkpoint as Mock).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseStart = resolve;
        }),
    );
    const stepHandler = createStepHandler(
      mockContext,
      mockCheckpoint,
      mockParentContext,
      createStepId,
      createDefaultLogger(),
    );
    const stepFn = vi.fn().mockResolvedValue("late");

    let settled = false;
    void stepHandler("charge", stepFn, {
      semantics: StepSemantics.AtMostOnce,
    }).then(
      () => (settled = true),
      () => (settled = true),
    );
    await vi.waitFor(() =>
      expect(mockCheckpoint.checkpoint).toHaveBeenCalled(),
    );

    // The invocation is terminated (for example at its deadline), then the
    // START reply arrives.
    (
      mockContext.terminationManager.isTerminationRequested as Mock
    ).mockReturnValue(true);
    releaseStart();
    await new Promise((resolve) => setImmediate(resolve));

    expect(stepFn).not.toHaveBeenCalled();
    expect(settled).toBe(false);
    expect(mockCheckpoint.checkpoint).toHaveBeenCalledTimes(1);
  });

  describe("interrupted step with AT_MOST_ONCE_PER_RETRY", () => {
    const setupInterruptedStep = (stepId: string): void => {
      const hashedStepId = hashId(stepId);
      (mockContext as any)._stepData[hashedStepId] = {
        Id: hashedStepId,
        Status: OperationStatus.STARTED,
        StepDetails: { Attempt: 0 },
      };
      (mockContext.getStepData as Mock).mockReturnValue(
        (mockContext as any)._stepData[hashedStepId],
      );
    };

    it("should pass metadata to markOperationState when retryStrategy returns shouldRetry: false (no crash on fresh replay)", async () => {
      setupInterruptedStep("step-1");

      const stepHandler = createStepHandler(
        mockContext,
        mockCheckpoint,
        mockParentContext,
        createStepId,
        createDefaultLogger(),
      );

      const stepFn = vi.fn().mockResolvedValue("never-runs");

      await expect(
        stepHandler("test-step", stepFn, {
          semantics: StepSemantics.AtMostOnce,
          retryStrategy: () => ({ shouldRetry: false }),
        }),
      ).rejects.toBeDefined();

      // The fix: COMPLETED must be marked WITH metadata, otherwise the checkpoint
      // manager throws "metadata required on first call" on a cold replay where
      // the operations map is empty.
      expect(mockCheckpoint.markOperationState).toHaveBeenCalledWith(
        "step-1",
        OperationLifecycleState.COMPLETED,
        {
          metadata: {
            stepId: "step-1",
            name: "test-step",
            type: OperationType.STEP,
            subType: OperationSubType.STEP,
            parentId: undefined,
          },
        },
      );

      // Step body must NOT be re-executed under AT_MOST_ONCE_PER_RETRY.
      expect(stepFn).not.toHaveBeenCalled();

      // Failure must be checkpointed.
      expect(mockCheckpoint.checkpoint).toHaveBeenCalledWith(
        "step-1",
        expect.objectContaining({
          Action: "FAIL",
          Type: OperationType.STEP,
          SubType: OperationSubType.STEP,
        }),
      );
    });

    it("should throw a StepError (not StepInterruptedError) to the handler, preserving the cause", async () => {
      setupInterruptedStep("step-1");

      const stepHandler = createStepHandler(
        mockContext,
        mockCheckpoint,
        mockParentContext,
        createStepId,
        createDefaultLogger(),
      );

      const stepFn = vi.fn().mockResolvedValue("never-runs");

      let caught: unknown;
      try {
        await stepHandler("test-step", stepFn, {
          semantics: StepSemantics.AtMostOnce,
          retryStrategy: () => ({ shouldRetry: false }),
        });
      } catch (err) {
        caught = err;
      }

      // Public contract: handlers always receive a DurableOperationError subclass
      // (StepError for step failures). StepInterruptedError is an internal sentinel
      // passed only to retryStrategy.
      expect(caught).toBeDefined();
      const err = caught as Error & { cause?: Error; errorType?: string };
      expect(err.name).toBe("StepError");
      expect(err.errorType).toBe("StepError");
      // The cause chain preserves the original interruption signal so users can
      // detect it via err.cause?.name === "StepInterruptedError" if they need to.
      expect(err.cause?.name).toBe("StepInterruptedError");
    });

    it("should call retryStrategy with a StepInterruptedError instance", async () => {
      setupInterruptedStep("step-1");

      const stepHandler = createStepHandler(
        mockContext,
        mockCheckpoint,
        mockParentContext,
        createStepId,
        createDefaultLogger(),
      );

      const retryStrategy = vi.fn().mockReturnValue({ shouldRetry: false });

      await expect(
        stepHandler("test-step", vi.fn(), {
          semantics: StepSemantics.AtMostOnce,
          retryStrategy,
        }),
      ).rejects.toBeDefined();

      expect(retryStrategy).toHaveBeenCalledTimes(1);
      const [errorArg, attempt] = retryStrategy.mock.calls[0];
      expect(errorArg).toBeInstanceOf(Error);
      expect((errorArg as Error).name).toBe("StepInterruptedError");
      expect(typeof attempt).toBe("number");
    });
  });
});
