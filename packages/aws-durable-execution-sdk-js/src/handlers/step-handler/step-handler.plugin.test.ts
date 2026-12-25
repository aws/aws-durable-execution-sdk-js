import {
  vi,
  describe,
  it,
  expect,
  beforeEach,
  type Mocked,
  type Mock,
} from "vitest";
import { createStepHandler } from "./step-handler";
import { ExecutionContext, StepSemantics } from "../../types";
import { Context } from "aws-lambda";
import { createDefaultLogger } from "../../utils/logger/default-logger";
import { Checkpoint } from "../../utils/checkpoint/checkpoint-helper";
import {
  DurableInstrumentationPlugin,
  AttemptEndInfoOutcome,
} from "../../types/plugin";
import { OperationAction, OperationStatus } from "../../types/wire";
import { hashId } from "../../utils/step-id-utils/step-id-utils";

describe("Step Handler - plugin hooks", () => {
  let mockContext: ExecutionContext;
  let mockCheckpoint: Checkpoint;
  let mockParentContext: Context;
  let createStepId: () => string;
  let stepIdCounter = 0;
  let mockPlugin: Mocked<DurableInstrumentationPlugin>;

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

    mockPlugin = {
      onOperationAttemptStart: vi.fn(),
      onOperationAttemptEnd: vi.fn(),
      wrapOperationAttemptFn: vi.fn(),
    };

    (mockPlugin.wrapOperationAttemptFn as Mock).mockImplementation(
      (_info: unknown, fn: () => unknown) => fn(),
    );
  });

  it("should call onOperationAttemptStart and onOperationAttemptEnd with succeeded outcome on success", async () => {
    const beforeTime = new Date();
    const stepHandler = createStepHandler(
      mockContext,
      mockCheckpoint,
      mockParentContext,
      createStepId,
      createDefaultLogger(),
      undefined,
      undefined,
      mockPlugin,
    );

    const stepFn = vi.fn().mockResolvedValue("result");

    await stepHandler("my-step", stepFn);
    const afterTime = new Date();

    expect(mockPlugin.onOperationAttemptStart).toHaveBeenCalledTimes(1);
    expect(mockPlugin.onOperationAttemptStart).toHaveBeenCalledWith(
      expect.objectContaining({ attempt: 1, isReplay: false }),
    );

    // Verify startTimestamp is the current time, not from stepData
    const attemptInfo = (mockPlugin.onOperationAttemptStart as Mock).mock
      .calls[0][0];
    expect(attemptInfo.startTimestamp).toBeInstanceOf(Date);
    expect(attemptInfo.startTimestamp.getTime()).toBeGreaterThanOrEqual(
      beforeTime.getTime(),
    );
    expect(attemptInfo.startTimestamp.getTime()).toBeLessThanOrEqual(
      afterTime.getTime(),
    );

    expect(mockPlugin.wrapOperationAttemptFn).toHaveBeenCalledTimes(1);
    expect(mockPlugin.wrapOperationAttemptFn).toHaveBeenCalledWith(
      expect.objectContaining({ attempt: 1, isReplay: false }),
      expect.any(Function),
    );

    expect(mockPlugin.onOperationAttemptEnd).toHaveBeenCalledTimes(1);
    expect(mockPlugin.onOperationAttemptEnd).toHaveBeenCalledWith(
      expect.objectContaining({
        attempt: 1,
        isReplay: false,
        outcome: AttemptEndInfoOutcome.SUCCEEDED,
      }),
    );
  });

  it("should call onOperationAttemptEnd with failed outcome when step fails without retry", async () => {
    const stepError = new Error("step blew up");
    const stepHandler = createStepHandler(
      mockContext,
      mockCheckpoint,
      mockParentContext,
      createStepId,
      createDefaultLogger(),
      undefined,
      undefined,
      mockPlugin,
    );

    const stepFn = vi.fn().mockRejectedValue(stepError);

    await expect(
      stepHandler("my-step", stepFn, {
        retryStrategy: () => ({ shouldRetry: false }),
      }),
    ).rejects.toThrow();

    expect(mockPlugin.onOperationAttemptStart).toHaveBeenCalledTimes(1);
    expect(mockPlugin.wrapOperationAttemptFn).toHaveBeenCalledTimes(1);
    expect(mockPlugin.wrapOperationAttemptFn).toHaveBeenCalledWith(
      expect.objectContaining({ attempt: 1, isReplay: false }),
      expect.any(Function),
    );
    expect(mockPlugin.onOperationAttemptEnd).toHaveBeenCalledTimes(1);
    expect(mockPlugin.onOperationAttemptEnd).toHaveBeenCalledWith(
      expect.objectContaining({
        attempt: 1,
        isReplay: false,
        outcome: AttemptEndInfoOutcome.FAILED,
        error: stepError,
      }),
    );
  });

  it("should call onOperationAttemptEnd with failed outcome when step fails and will retry", async () => {
    let callCount = 0;
    const stepFn = vi.fn().mockImplementation(async () => {
      callCount++;
      if (callCount === 1) {
        throw new Error("transient failure");
      }
      return "recovered";
    });

    const stepHandler = createStepHandler(
      mockContext,
      mockCheckpoint,
      mockParentContext,
      createStepId,
      createDefaultLogger(),
      undefined,
      undefined,
      mockPlugin,
    );

    const result = await stepHandler("my-step", stepFn, {
      retryStrategy: (_error, attempt) => ({
        shouldRetry: attempt < 2,
        delay: { seconds: 0 },
      }),
    });

    expect(result).toBe("recovered");

    // First attempt: start + failed end
    // Second attempt: start + succeeded end
    expect(mockPlugin.onOperationAttemptStart).toHaveBeenCalledTimes(2);
    expect(mockPlugin.wrapOperationAttemptFn).toHaveBeenCalledTimes(2);
    expect(mockPlugin.onOperationAttemptEnd).toHaveBeenCalledTimes(2);

    expect(mockPlugin.wrapOperationAttemptFn).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ attempt: 1, isReplay: false }),
      expect.any(Function),
    );

    expect(mockPlugin.wrapOperationAttemptFn).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ attempt: 1, isReplay: false }),
      expect.any(Function),
    );

    expect(mockPlugin.onOperationAttemptEnd).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        isReplay: false,
        outcome: AttemptEndInfoOutcome.FAILED,
        error: expect.any(Error),
      }),
    );

    expect(mockPlugin.onOperationAttemptEnd).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        isReplay: false,
        outcome: AttemptEndInfoOutcome.SUCCEEDED,
      }),
    );
  });

  it("should propagate errors thrown within wrapOperationAttemptFn", async () => {
    const wrapError = new Error("wrapOperationAttemptFn exploded");

    (mockPlugin.wrapOperationAttemptFn as Mock).mockImplementation(
      (_info: unknown, fn: () => unknown) => {
        fn();
        throw wrapError;
      },
    );

    const stepHandler = createStepHandler(
      mockContext,
      mockCheckpoint,
      mockParentContext,
      createStepId,
      createDefaultLogger(),
      undefined,
      undefined,
      mockPlugin,
    );

    const stepFn = vi.fn().mockResolvedValue("result");

    await expect(
      stepHandler("my-step", stepFn, {
        retryStrategy: () => ({ shouldRetry: false }),
      }),
    ).rejects.toThrow("wrapOperationAttemptFn exploded");

    expect(stepFn).toHaveBeenCalled();
  });

  it("should not throw when plugin hooks are undefined", async () => {
    const emptyPlugin: DurableInstrumentationPlugin = {};

    const stepHandler = createStepHandler(
      mockContext,
      mockCheckpoint,
      mockParentContext,
      createStepId,
      createDefaultLogger(),
      undefined,
      undefined,
      emptyPlugin,
    );

    const stepFn = vi.fn().mockResolvedValue("result");

    const result = await stepHandler("my-step", stepFn);
    expect(result).toBe("result");
  });

  describe("interrupted AtMostOnce step on replay", () => {
    const interruptedStep = (): void => {
      (mockContext.getStepData as Mock).mockReturnValue({
        Id: hashId("step-1"),
        Status: OperationStatus.STARTED,
        StepDetails: { Attempt: 0 },
      });
      mockPlugin.onOperationStart = vi.fn();
      mockPlugin.onOperationEnd = vi.fn();
    };

    it("calls start, attempt end and end hooks when the step fails", async () => {
      interruptedStep();
      const stepHandler = createStepHandler(
        mockContext,
        mockCheckpoint,
        mockParentContext,
        createStepId,
        createDefaultLogger(),
        undefined,
        undefined,
        mockPlugin,
      );

      await expect(
        stepHandler("charge", vi.fn(), {
          semantics: StepSemantics.AtMostOnce,
          retryStrategy: () => ({ shouldRetry: false }),
        }),
      ).rejects.toThrow();

      expect(mockPlugin.onOperationStart).toHaveBeenCalledTimes(1);
      expect(mockPlugin.onOperationStart).toHaveBeenCalledWith(
        expect.objectContaining({ isReplay: true, name: "charge" }),
      );
      expect(mockPlugin.onOperationAttemptEnd).toHaveBeenCalledTimes(1);
      expect(mockPlugin.onOperationAttemptEnd).toHaveBeenCalledWith(
        expect.objectContaining({
          attempt: 1,
          outcome: AttemptEndInfoOutcome.FAILED,
          error: expect.objectContaining({ name: "StepInterruptedError" }),
        }),
      );
      expect(mockPlugin.onOperationEnd).toHaveBeenCalledTimes(1);
      expect(mockPlugin.onOperationEnd).toHaveBeenCalledWith(
        expect.objectContaining({
          isReplay: false,
          error: expect.objectContaining({ name: "StepInterruptedError" }),
        }),
      );
      expect(mockPlugin.onOperationAttemptStart).not.toHaveBeenCalled();
    });

    it("calls start and attempt end hooks, and no end hook, when the step retries", async () => {
      interruptedStep();
      // Stop after the RETRY: the retry timer never fires in this test.
      (mockCheckpoint.waitForRetryTimer as Mock).mockReturnValue(
        new Promise(() => {}),
      );
      const stepHandler = createStepHandler(
        mockContext,
        mockCheckpoint,
        mockParentContext,
        createStepId,
        createDefaultLogger(),
        undefined,
        undefined,
        mockPlugin,
      );

      void stepHandler("charge", vi.fn(), {
        semantics: StepSemantics.AtMostOnce,
        retryStrategy: () => ({ shouldRetry: true, delay: { seconds: 1 } }),
      });
      await vi.waitFor(() =>
        expect(mockCheckpoint.waitForRetryTimer).toHaveBeenCalled(),
      );

      expect(mockPlugin.onOperationStart).toHaveBeenCalledTimes(1);
      expect(mockPlugin.onOperationAttemptEnd).toHaveBeenCalledTimes(1);
      expect(mockPlugin.onOperationAttemptEnd).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: AttemptEndInfoOutcome.FAILED }),
      );
      expect(mockPlugin.onOperationEnd).not.toHaveBeenCalled();
    });

    // A map with minSuccessful=1 replays while one item holds an AtMostOnce
    // step left STARTED by a timeout. The sibling completes the map while the
    // replayed start hook is in flight, which must not drop the FAIL/RETRY the
    // step queues. checkpoint() drops a checkpoint queued after the ancestor
    // finished and never settles it.
    const stepHandlerForReplay = (shouldRetry: boolean) =>
      createStepHandler(
        mockContext,
        mockCheckpoint,
        mockParentContext,
        createStepId,
        createDefaultLogger(),
        undefined,
        undefined,
        mockPlugin,
      )("charge", vi.fn(), {
        semantics: StepSemantics.AtMostOnce,
        retryStrategy: () =>
          shouldRetry
            ? { shouldRetry: true, delay: { seconds: 1 } }
            : { shouldRetry: false },
      });

    const replayWhileSiblingFinishes = (
      shouldRetry: boolean,
      events: string[],
    ): void => {
      let ancestorFinished = false;
      (mockCheckpoint as any).hasFinishedAncestor = vi.fn(
        () => ancestorFinished,
      );
      (mockCheckpoint.checkpoint as Mock).mockImplementation(
        (_stepId: string, input: { Action: OperationAction }) => {
          if (ancestorFinished) {
            events.push(`${input.Action}:dropped`);
            return new Promise<void>(() => {});
          }
          events.push(input.Action);
          return Promise.resolve();
        },
      );
      mockPlugin.onOperationStart = vi.fn(async () => {
        events.push("onOperationStart");
        ancestorFinished = true;
        await Promise.resolve();
      });
      mockPlugin.onOperationAttemptEnd = vi.fn(async () => {
        events.push("onOperationAttemptEnd");
      });
      mockPlugin.onOperationEnd = vi.fn(async () => {
        events.push("onOperationEnd");
      });
      void stepHandlerForReplay(shouldRetry).catch(() => {});
    };

    it("queues FAIL before the replay start hook when a sibling finishes during the hook", async () => {
      interruptedStep();
      const events: string[] = [];
      replayWhileSiblingFinishes(false, events);

      await vi.waitFor(() => expect(events).toHaveLength(4));

      expect(events).toEqual([
        OperationAction.FAIL,
        "onOperationStart",
        "onOperationAttemptEnd",
        "onOperationEnd",
      ]);
    });

    it("queues RETRY before the replay start hook when a sibling finishes during the hook", async () => {
      interruptedStep();
      (mockCheckpoint.waitForRetryTimer as Mock).mockReturnValue(
        new Promise(() => {}),
      );
      const events: string[] = [];
      replayWhileSiblingFinishes(true, events);

      await vi.waitFor(() =>
        expect(mockCheckpoint.waitForRetryTimer).toHaveBeenCalled(),
      );

      expect(events).toEqual([
        OperationAction.RETRY,
        "onOperationStart",
        "onOperationAttemptEnd",
      ]);
    });

    // The RETRY above is queued while the ancestor still runs, and the sibling
    // finishes the map during the round trip. The next attempt then drops its
    // hooks and checkpoints, so no end hook could follow a replayed start hook.
    it("skips replay hooks when a sibling finishes while RETRY is in flight", async () => {
      interruptedStep();
      // Stop after the RETRY: the retry timer never fires in this test.
      (mockCheckpoint.waitForRetryTimer as Mock).mockReturnValue(
        new Promise(() => {}),
      );
      let ancestorFinished = false;
      (mockCheckpoint as any).hasFinishedAncestor = vi.fn(
        () => ancestorFinished,
      );
      (mockCheckpoint.checkpoint as Mock).mockImplementation(
        (_stepId: string, input: { Action: OperationAction }) => {
          if (input.Action === OperationAction.RETRY) {
            ancestorFinished = true;
          }
          return Promise.resolve();
        },
      );
      const stepHandler = createStepHandler(
        mockContext,
        mockCheckpoint,
        mockParentContext,
        createStepId,
        createDefaultLogger(),
        undefined,
        undefined,
        mockPlugin,
      );

      void stepHandler("charge", vi.fn(), {
        semantics: StepSemantics.AtMostOnce,
        retryStrategy: () => ({ shouldRetry: true, delay: { seconds: 1 } }),
      }).catch(() => {});

      await vi.waitFor(() =>
        expect(mockCheckpoint.waitForRetryTimer).toHaveBeenCalled(),
      );

      expect(mockCheckpoint.checkpoint).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ Action: OperationAction.RETRY }),
      );
      expect(mockPlugin.onOperationStart).not.toHaveBeenCalled();
      expect(mockPlugin.onOperationAttemptEnd).not.toHaveBeenCalled();
      expect(mockPlugin.onOperationEnd).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["the default semantics", undefined],
    ["AtMostOnce", { semantics: StepSemantics.AtMostOnce }],
  ])(
    "should not call plugin hooks when an ancestor context has finished with %s",
    async (_label, options) => {
      (mockCheckpoint as any).hasFinishedAncestor = vi
        .fn()
        .mockReturnValue(true);
      mockPlugin.onOperationStart = vi.fn();
      mockPlugin.onOperationEnd = vi.fn();
      const stepHandler = createStepHandler(
        mockContext,
        mockCheckpoint,
        mockParentContext,
        createStepId,
        createDefaultLogger(),
        undefined,
        undefined,
        mockPlugin,
      );

      const stepFn = vi.fn().mockResolvedValue("result");
      await stepHandler("late-step", stepFn, options);

      expect(stepFn).toHaveBeenCalledTimes(1);
      expect(mockCheckpoint.hasFinishedAncestor).toHaveBeenCalledWith("step-1");
      expect(mockPlugin.onOperationStart).not.toHaveBeenCalled();
      expect(mockPlugin.onOperationAttemptStart).not.toHaveBeenCalled();
      expect(mockPlugin.wrapOperationAttemptFn).not.toHaveBeenCalled();
      expect(mockPlugin.onOperationAttemptEnd).not.toHaveBeenCalled();
      expect(mockPlugin.onOperationEnd).not.toHaveBeenCalled();
    },
  );

  it("should skip hooks when an ancestor finishes during an AtMostOnce START", async () => {
    let releaseStart: () => void = () => {};
    (mockCheckpoint.checkpoint as Mock)
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseStart = resolve;
          }),
      )
      .mockImplementationOnce(() => new Promise<void>(() => {}));
    let ancestorFinished = false;
    (mockCheckpoint as any).hasFinishedAncestor = vi.fn(() => ancestorFinished);
    mockPlugin.onOperationStart = vi.fn();
    mockPlugin.onOperationEnd = vi.fn();
    const stepHandler = createStepHandler(
      mockContext,
      mockCheckpoint,
      mockParentContext,
      createStepId,
      createDefaultLogger(),
      undefined,
      undefined,
      mockPlugin,
    );
    const stepFn = vi.fn().mockResolvedValue("result");

    void stepHandler("late-step", stepFn, {
      semantics: StepSemantics.AtMostOnce,
    });
    await vi.waitFor(() =>
      expect(mockCheckpoint.checkpoint).toHaveBeenCalledTimes(1),
    );

    // The map finishes while the START checkpoint is in flight. Its SUCCEED
    // checkpoint is then dropped, so the abandoned step stays parked.
    ancestorFinished = true;
    releaseStart();

    await vi.waitFor(() => expect(stepFn).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(mockCheckpoint.checkpoint).toHaveBeenCalledTimes(2),
    );
    expect(mockPlugin.onOperationStart).not.toHaveBeenCalled();
    expect(mockPlugin.onOperationAttemptStart).not.toHaveBeenCalled();
    expect(mockPlugin.wrapOperationAttemptFn).not.toHaveBeenCalled();
    expect(mockPlugin.onOperationAttemptEnd).not.toHaveBeenCalled();
    expect(mockPlugin.onOperationEnd).not.toHaveBeenCalled();
  });

  it("should skip the hooks of a later attempt when an ancestor finishes during the retry wait", async () => {
    mockPlugin.onOperationStart = vi.fn();
    (mockCheckpoint as any).hasFinishedAncestor = vi
      .fn()
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    const stepHandler = createStepHandler(
      mockContext,
      mockCheckpoint,
      mockParentContext,
      createStepId,
      createDefaultLogger(),
      undefined,
      undefined,
      mockPlugin,
    );
    const stepFn = vi
      .fn()
      .mockRejectedValueOnce(new Error("first attempt fails"))
      .mockResolvedValue("ok");

    await stepHandler("retried", stepFn, {
      retryStrategy: () => ({ shouldRetry: true, delay: { seconds: 1 } }),
    });

    expect(stepFn).toHaveBeenCalledTimes(2);
    expect(mockPlugin.onOperationStart).toHaveBeenCalledTimes(1);
    expect(mockPlugin.onOperationAttemptStart).toHaveBeenCalledTimes(1);
    expect(mockPlugin.onOperationAttemptEnd).toHaveBeenCalledTimes(1);
  });

  it("should not call plugin hooks for an interrupted AtMostOnce step when an ancestor context has finished", async () => {
    (mockCheckpoint as any).hasFinishedAncestor = vi.fn().mockReturnValue(true);
    mockPlugin.onOperationStart = vi.fn();
    mockPlugin.onOperationEnd = vi.fn();
    (mockContext.getStepData as Mock).mockReturnValue({
      Id: hashId("step-1"),
      Status: OperationStatus.STARTED,
      StepDetails: { Attempt: 0 },
    });
    const stepHandler = createStepHandler(
      mockContext,
      mockCheckpoint,
      mockParentContext,
      createStepId,
      createDefaultLogger(),
      undefined,
      undefined,
      mockPlugin,
    );

    await expect(
      stepHandler("charge", vi.fn(), {
        semantics: StepSemantics.AtMostOnce,
        retryStrategy: () => ({ shouldRetry: false }),
      }),
    ).rejects.toThrow();

    expect(mockPlugin.onOperationStart).not.toHaveBeenCalled();
    expect(mockPlugin.onOperationAttemptEnd).not.toHaveBeenCalled();
    expect(mockPlugin.onOperationEnd).not.toHaveBeenCalled();
  });

  it("should call onOperationStart with isReplay true on subsequent retry attempts", async () => {
    const stepId = "step-1";
    const hashedStepId = hashId(stepId);

    // Track getStepData calls to return appropriate state at each point
    // in the retry lifecycle.
    // The default semantics is AtLeastOnce:
    //   executeStepLogic call 1:
    //     1. top of executeStepLogic: null (not started yet)
    //     2. try block (computing currentAttempt): null (Attempt 0 → currentAttempt=1)
    //     3. catch block (computing currentAttempt after error): null
    //     4. after RETRY checkpoint: { Attempt: 1 }
    //     5. for NextAttemptTimestamp: { Attempt: 1 }
    //   waitForRetryTimer resolves, then executeStepLogic call 2:
    //     6. top of executeStepLogic: { Attempt: 1, Status: PENDING } — not STARTED
    //     7. try block (computing currentAttempt): { Attempt: 1 }
    //     8. after SUCCEED checkpoint: { Status: SUCCEEDED, Attempt: 1 }
    let getStepDataCallCount = 0;
    (mockContext.getStepData as Mock).mockImplementation(() => {
      getStepDataCallCount++;
      if (getStepDataCallCount <= 3) {
        return null;
      }
      if (getStepDataCallCount <= 7) {
        return {
          Id: hashedStepId,
          Status: OperationStatus.PENDING,
          StepDetails: {
            Attempt: 1,
          },
        };
      }
      return {
        Id: hashedStepId,
        Status: OperationStatus.SUCCEEDED,
        StepDetails: {
          Attempt: 1,
          Result: JSON.stringify("recovered"),
        },
      };
    });

    mockPlugin.onOperationStart = vi.fn();

    let callCount = 0;
    const stepFn = vi.fn().mockImplementation(async () => {
      callCount++;
      if (callCount === 1) {
        throw new Error("transient failure");
      }
      return "recovered";
    });

    const stepHandler = createStepHandler(
      mockContext,
      mockCheckpoint,
      mockParentContext,
      createStepId,
      createDefaultLogger(),
      undefined,
      undefined,
      mockPlugin,
    );

    const result = await stepHandler("my-step", stepFn, {
      retryStrategy: (_error, attempt) => ({
        shouldRetry: attempt < 3,
        delay: { seconds: 0 },
      }),
    });

    expect(result).toBe("recovered");

    // onOperationStart should be called twice:
    // 1st: isReplay false (first attempt, Attempt=0 from null)
    // 2nd: isReplay true (retry attempt, Attempt=1)
    expect(mockPlugin.onOperationStart).toHaveBeenCalledTimes(2);
    expect(mockPlugin.onOperationStart).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ isReplay: false }),
    );
    expect(mockPlugin.onOperationStart).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ isReplay: true }),
    );
  });
});
