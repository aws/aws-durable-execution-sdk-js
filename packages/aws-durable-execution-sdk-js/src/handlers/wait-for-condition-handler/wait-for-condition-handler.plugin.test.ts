import {
  vi,
  describe,
  it,
  expect,
  beforeEach,
  type Mocked,
  type Mock,
} from "vitest";
import { createWaitForConditionHandler } from "./wait-for-condition-handler";
import {
  ExecutionContext,
  WaitForConditionCheckFunc,
  WaitForConditionConfig,
  DurableLogger,
} from "../../types";
import { createDefaultLogger } from "../../utils/logger/default-logger";
import { Checkpoint } from "../../utils/checkpoint/checkpoint-helper";
import {
  DurableInstrumentationPlugin,
  AttemptEndInfoOutcome,
} from "../../types/plugin";
import { OperationStatus, OperationAction } from "../../types/wire";
import { hashId } from "../../utils/step-id-utils/step-id-utils";

describe("WaitForCondition Handler - plugin hooks", () => {
  let mockContext: ExecutionContext;
  let mockCheckpoint: Checkpoint;
  let createStepId: Mock;
  let mockPlugin: Mocked<DurableInstrumentationPlugin>;

  beforeEach(() => {
    vi.clearAllMocks();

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

    createStepId = vi.fn().mockReturnValue("step-1");

    mockPlugin = {
      onOperationAttemptStart: vi.fn(),
      onOperationAttemptEnd: vi.fn(),
      wrapOperationAttemptFn: vi.fn(),
    };
  });

  it("should call onOperationAttemptStart and onOperationAttemptEnd with succeeded on condition met", async () => {
    (mockPlugin.wrapOperationAttemptFn as Mock).mockImplementation(
      (_info: unknown, fn: () => unknown) => fn(),
    );

    const beforeTime = new Date();
    const handler = createWaitForConditionHandler(
      mockContext,
      mockCheckpoint,
      createStepId,
      createDefaultLogger(),
      undefined,
      undefined,
      mockPlugin,
    );

    const checkFunc: WaitForConditionCheckFunc<string, DurableLogger> = vi
      .fn()
      .mockResolvedValue("done");
    const config: WaitForConditionConfig<string> = {
      waitStrategy: () => ({ shouldContinue: false }),
      initialState: "start",
    };

    await handler("my-condition", checkFunc, config);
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

  it("should call onOperationAttemptEnd with failed when check throws", async () => {
    const checkError = new Error("check blew up");

    (mockPlugin.wrapOperationAttemptFn as Mock).mockImplementation(
      (_info: unknown, fn: () => unknown) => fn(),
    );

    const handler = createWaitForConditionHandler(
      mockContext,
      mockCheckpoint,
      createStepId,
      createDefaultLogger(),
      undefined,
      undefined,
      mockPlugin,
    );

    const checkFunc: WaitForConditionCheckFunc<string, DurableLogger> = vi
      .fn()
      .mockRejectedValue(checkError);
    const config: WaitForConditionConfig<string> = {
      waitStrategy: () => ({ shouldContinue: false }),
      initialState: "start",
    };

    await expect(handler("my-condition", checkFunc, config)).rejects.toThrow();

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
        error: checkError,
      }),
    );
  });

  it("should call onOperationAttemptEnd with succeeded when condition not yet met (check ran successfully)", async () => {
    const handler = createWaitForConditionHandler(
      mockContext,
      mockCheckpoint,
      createStepId,
      createDefaultLogger(),
      undefined,
      undefined,
      mockPlugin,
    );

    (mockPlugin.wrapOperationAttemptFn as Mock).mockImplementation(
      (_info: unknown, fn: () => unknown) => fn(),
    );

    let callCount = 0;
    const checkFunc: WaitForConditionCheckFunc<number, DurableLogger> = vi.fn(
      async () => ++callCount,
    );
    const config: WaitForConditionConfig<number> = {
      waitStrategy: vi
        .fn()
        .mockReturnValueOnce({
          shouldContinue: true,
          delay: { seconds: 5 },
        })
        .mockReturnValue({ shouldContinue: false }),
      initialState: 0,
    };

    await handler("my-condition", checkFunc, config);

    // First attempt: start + succeeded end (check ran successfully, condition continues)
    // Second attempt: start + succeeded end (check ran successfully, condition done)
    expect(mockPlugin.onOperationAttemptStart).toHaveBeenCalledTimes(2);
    expect(mockPlugin.onOperationAttemptEnd).toHaveBeenCalledTimes(2);

    expect(mockPlugin.onOperationAttemptEnd).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        isReplay: false,
        outcome: AttemptEndInfoOutcome.SUCCEEDED,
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

    const handler = createWaitForConditionHandler(
      mockContext,
      mockCheckpoint,
      createStepId,
      createDefaultLogger(),
      undefined,
      undefined,
      mockPlugin,
    );

    const checkFunc: WaitForConditionCheckFunc<string, DurableLogger> = vi
      .fn()
      .mockResolvedValue("done");
    const config: WaitForConditionConfig<string> = {
      waitStrategy: () => ({ shouldContinue: false }),
      initialState: "start",
    };

    await expect(handler("my-condition", checkFunc, config)).rejects.toThrow(
      "wrapOperationAttemptFn exploded",
    );

    expect(checkFunc).toHaveBeenCalled();
  });

  it("should report the attempt start and end time on succeeded, retry and failed attempts", async () => {
    (mockPlugin.wrapOperationAttemptFn as Mock).mockImplementation(
      (_info: unknown, fn: () => unknown) => fn(),
    );
    // The operation's backend start and end times. The end is after the
    // local attempt times in this test, as a service end time would be.
    const operationStart = new Date(Date.now() - 60_000);
    const operationEnd = new Date(Date.now() + 60_000);
    mockPlugin.onOperationEnd = vi.fn();
    (mockContext.getStepData as Mock).mockImplementation(() => {
      const checkpointCalls = (mockCheckpoint.checkpoint as Mock).mock.calls;
      if (checkpointCalls.length === 0) {
        return null;
      }
      // A RETRY record has no end time; a terminal record does.
      const lastAction = checkpointCalls[checkpointCalls.length - 1][1].Action;
      return {
        StartTimestamp: operationStart,
        EndTimestamp:
          lastAction === OperationAction.RETRY ? undefined : operationEnd,
        StepDetails: {},
      };
    });
    const sleep = (ms: number): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, ms));
    let call = 0;
    const checkFunc: WaitForConditionCheckFunc<number, DurableLogger> = vi.fn(
      async () => {
        await sleep(20);
        if (++call === 3) {
          throw new Error("check failed");
        }
        return call;
      },
    );
    const handler = createWaitForConditionHandler(
      mockContext,
      mockCheckpoint,
      createStepId,
      createDefaultLogger(),
      undefined,
      undefined,
      mockPlugin,
    );

    await expect(
      handler("my-condition", checkFunc, {
        // Continue after attempt 1 (RETRY). Attempt 2 stops (SUCCEED).
        waitStrategy: (state: number) =>
          state === 1
            ? { shouldContinue: true, delay: { seconds: 1 } }
            : { shouldContinue: false },
        initialState: 0,
      }),
    ).resolves.toBe(2);

    // A new operation whose check throws (FAIL).
    call = 2;
    await expect(
      handler("my-condition", checkFunc, {
        waitStrategy: () => ({ shouldContinue: false }),
        initialState: 0,
      }),
    ).rejects.toThrow();

    const starts = (mockPlugin.onOperationAttemptStart as Mock).mock.calls.map(
      ([info]) => info,
    );
    const ends = (mockPlugin.onOperationAttemptEnd as Mock).mock.calls.map(
      ([info]) => info,
    );
    // Each attempt end reports the start time its attempt start reported,
    // not the operation's start time.
    expect(ends.map((info) => info.startTimestamp)).toEqual(
      starts.map((info) => info.startTimestamp),
    );
    expect(ends.map((info) => info.outcome)).toEqual([
      AttemptEndInfoOutcome.SUCCEEDED,
      AttemptEndInfoOutcome.SUCCEEDED,
      AttemptEndInfoOutcome.FAILED,
    ]);
    for (const [index, info] of ends.entries()) {
      expect(info.startTimestamp).toBeInstanceOf(Date);
      expect(info.endTimestamp).toBeInstanceOf(Date);
      // The RETRY record has no end time, so that attempt ends at local
      // time. Terminal attempts use the record's end, as the operation does.
      if (index === 0) {
        expect(info.endTimestamp).not.toEqual(operationEnd);
      } else {
        expect(info.endTimestamp).toEqual(operationEnd);
      }
      expect(
        info.endTimestamp.getTime() - info.startTimestamp.getTime(),
      ).toBeGreaterThanOrEqual(15);
    }

    // The operation end keeps the operation's backend start and end times,
    // not the last attempt's. Attempt-end overrides must not leak into it.
    const operationEnds = (mockPlugin.onOperationEnd as Mock).mock.calls.map(
      ([info]) => info,
    );
    expect(operationEnds).toHaveLength(2);
    for (const info of operationEnds) {
      expect(info.startTimestamp).toEqual(operationStart);
      expect(info.endTimestamp).toEqual(operationEnd);
    }
  });

  it("should stay parked when an ancestor finishes during the retry wait", async () => {
    (mockPlugin.wrapOperationAttemptFn as Mock).mockImplementation(
      (_info: unknown, fn: () => unknown) => fn(),
    );
    mockPlugin.onOperationStart = vi.fn();
    // Attempt 1 runs before the ancestor finishes. The retry timer then
    // resolves after the ancestor finished, so no attempt 2 may run.
    let ancestorFinished = false;
    (mockCheckpoint as any).hasFinishedAncestor = vi.fn(() => ancestorFinished);
    (mockCheckpoint.waitForRetryTimer as Mock).mockImplementation(async () => {
      ancestorFinished = true;
    });
    const handler = createWaitForConditionHandler(
      mockContext,
      mockCheckpoint,
      createStepId,
      createDefaultLogger(),
      undefined,
      undefined,
      mockPlugin,
    );

    const checkFunc = vi.fn().mockResolvedValue(1);
    const outcome = handler("my-condition", checkFunc, {
      waitStrategy: vi
        .fn()
        .mockReturnValue({ shouldContinue: true, delay: { seconds: 1 } }),
      initialState: 0,
    }).then(
      () => "resolved",
      (error: unknown) =>
        `rejected: ${error instanceof Error ? error.message : String(error)}`,
    );

    const result = await Promise.race([
      outcome,
      new Promise<string>((resolve) =>
        setTimeout(() => resolve("pending"), 50),
      ),
    ]);

    expect(result).toBe("pending");
    expect(checkFunc).toHaveBeenCalledTimes(1);
    expect(mockPlugin.onOperationStart).toHaveBeenCalledTimes(1);
    expect(mockPlugin.onOperationAttemptStart).toHaveBeenCalledTimes(1);
    expect(mockPlugin.onOperationAttemptEnd).toHaveBeenCalledTimes(1);
  });

  it("should not call start hooks when an ancestor finishes while the state is deserialized", async () => {
    (mockPlugin.wrapOperationAttemptFn as Mock).mockImplementation(
      (_info: unknown, fn: () => unknown) => fn(),
    );
    mockPlugin.onOperationStart = vi.fn();
    mockPlugin.onOperationEnd = vi.fn();

    let ancestorFinished = false;
    (mockCheckpoint as any).hasFinishedAncestor = vi.fn(() => ancestorFinished);

    // The deserialize runs while the ancestor finishes. The hooks must be
    // chosen after it, not before.
    const slowSerdes = {
      serialize: vi.fn(async (value: unknown) => JSON.stringify(value)),
      deserialize: vi.fn(async (data: string | undefined) => {
        ancestorFinished = true;
        return data === undefined ? undefined : JSON.parse(data);
      }),
    };

    const handler = createWaitForConditionHandler(
      mockContext,
      mockCheckpoint,
      createStepId,
      createDefaultLogger(),
      undefined,
      undefined,
      mockPlugin,
    );

    await handler("my-condition", vi.fn().mockResolvedValue("done"), {
      waitStrategy: () => ({ shouldContinue: false }),
      initialState: "start",
      serdes: slowSerdes,
    });

    expect(mockCheckpoint.hasFinishedAncestor).toHaveBeenCalledWith("step-1");
    expect(mockPlugin.onOperationStart).not.toHaveBeenCalled();
    expect(mockPlugin.onOperationAttemptStart).not.toHaveBeenCalled();
    expect(mockPlugin.wrapOperationAttemptFn).not.toHaveBeenCalled();
    expect(mockPlugin.onOperationAttemptEnd).not.toHaveBeenCalled();
    expect(mockPlugin.onOperationEnd).not.toHaveBeenCalled();
  });

  it("should not call plugin hooks when an ancestor context has finished", async () => {
    (mockCheckpoint as any).hasFinishedAncestor = vi.fn().mockReturnValue(true);
    mockPlugin.onOperationStart = vi.fn();
    mockPlugin.onOperationEnd = vi.fn();

    const handler = createWaitForConditionHandler(
      mockContext,
      mockCheckpoint,
      createStepId,
      createDefaultLogger(),
      undefined,
      undefined,
      mockPlugin,
    );

    const checkFunc: WaitForConditionCheckFunc<string, DurableLogger> = vi
      .fn()
      .mockResolvedValue("done");

    await handler("my-condition", checkFunc, {
      waitStrategy: () => ({ shouldContinue: false }),
      initialState: "start",
    });

    expect(checkFunc).toHaveBeenCalledTimes(1);
    expect(mockCheckpoint.hasFinishedAncestor).toHaveBeenCalledWith("step-1");
    expect(mockPlugin.onOperationStart).not.toHaveBeenCalled();
    expect(mockPlugin.onOperationAttemptStart).not.toHaveBeenCalled();
    expect(mockPlugin.wrapOperationAttemptFn).not.toHaveBeenCalled();
    expect(mockPlugin.onOperationAttemptEnd).not.toHaveBeenCalled();
    expect(mockPlugin.onOperationEnd).not.toHaveBeenCalled();
  });

  it("should not throw when plugin hooks are undefined", async () => {
    const emptyPlugin: DurableInstrumentationPlugin = {};

    const handler = createWaitForConditionHandler(
      mockContext,
      mockCheckpoint,
      createStepId,
      createDefaultLogger(),
      undefined,
      undefined,
      emptyPlugin,
    );

    const checkFunc: WaitForConditionCheckFunc<string, DurableLogger> = vi
      .fn()
      .mockResolvedValue("done");
    const config: WaitForConditionConfig<string> = {
      waitStrategy: () => ({ shouldContinue: false }),
      initialState: "start",
    };

    const result = await handler(checkFunc, config);
    expect(result).toBe("done");
  });

  it("should call onOperationStart with isReplay true on subsequent retry attempts", async () => {
    const stepId = "step-1";
    const hashedStepId = hashId(stepId);

    // Simulate the getStepData progression:
    // 1st call (top of executeCheckLogic, first attempt): null (not started)
    // After RETRY checkpoint and re-entering executeCheckLogic via recursion:
    // subsequent calls return data with Attempt: 1 and status STARTED
    let getStepDataCallCount = 0;
    (mockContext.getStepData as Mock).mockImplementation(() => {
      getStepDataCallCount++;
      if (getStepDataCallCount <= 2) {
        // First attempt: no step data
        return null;
      }
      // After RETRY checkpoint: return data indicating a retry with Attempt: 1
      // Status STARTED means the operation was already started (enters isReplay: true branch)
      return {
        Id: hashedStepId,
        Status: OperationStatus.STARTED,
        StepDetails: {
          Attempt: 1,
          Result: JSON.stringify("state-after-first-attempt"),
        },
      };
    });

    (mockPlugin.wrapOperationAttemptFn as Mock).mockImplementation(
      (_info: unknown, fn: () => unknown) => fn(),
    );
    mockPlugin.onOperationStart = vi.fn();

    let checkCallCount = 0;

    const handler = createWaitForConditionHandler(
      mockContext,
      mockCheckpoint,
      createStepId,
      createDefaultLogger(),
      undefined,
      undefined,
      mockPlugin,
    );

    const checkFunc: WaitForConditionCheckFunc<number, DurableLogger> = vi.fn(
      async () => ++checkCallCount,
    );
    const config: WaitForConditionConfig<number> = {
      waitStrategy: vi
        .fn()
        .mockReturnValueOnce({
          shouldContinue: true,
          delay: { seconds: 5 },
        })
        .mockReturnValue({ shouldContinue: false }),
      initialState: 0,
    };

    await handler("my-condition", checkFunc, config);

    // onOperationStart should be called twice:
    // 1st: isReplay false (first attempt, Attempt=0)
    // 2nd: isReplay true (second attempt, status is STARTED so enters the else branch)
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
