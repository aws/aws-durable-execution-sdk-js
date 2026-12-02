import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import {
  DurableContext,
  StepPauseInfo,
  withDurableExecution,
} from "@aws/durable-execution-sdk-js";
import { WaitingOperationStatus } from "../../../types/durable-operation";
import { LocalDurableTestRunner } from "../../local-durable-test-runner";
import { realSetTimeout } from "../../real-timers/real-timers";

/**
 * The local runner's client can pause, so a step's onPause hook runs locally after the
 * pause. The hook runs once per pause and not on the replay after the resume.
 */
beforeAll(() =>
  LocalDurableTestRunner.setupTestEnvironment({ skipTime: true }),
);
afterAll(() => LocalDurableTestRunner.teardownTestEnvironment());

/** Whether `promise` settles within a short window, measured in real time. */
const settlesSoon = (promise: Promise<unknown>): Promise<boolean> =>
  Promise.race([
    promise.then(
      () => true,
      () => true,
    ),
    new Promise<boolean>((resolve) =>
      realSetTimeout(() => resolve(false), 200),
    ),
  ]);

describe("onPause with the local runner", () => {
  it("runs the step hook once after the pause", async () => {
    const pauses: StepPauseInfo[] = [];

    const runner = new LocalDurableTestRunner({
      handlerFunction: withDurableExecution(
        async (_event: unknown, context: DurableContext) =>
          context.step(
            "flaky",
            async ({ attempt }) => {
              if (attempt < 2) {
                throw new Error(`attempt ${attempt} failed`);
              }
              return "done";
            },
            {
              retryStrategy: () => ({ shouldRetry: true, pause: true }),
              onPause: (info) => {
                pauses.push(info);
              },
            },
          ),
      ),
    });

    const execution = runner.run({ payload: {} });
    await runner.getOperation("flaky").waitForData();

    expect(await settlesSoon(execution)).toBe(false);
    expect(pauses).toHaveLength(1);
    expect(pauses[0]).toMatchObject({
      stepName: "flaky",
      attempt: 1,
      error: expect.objectContaining({ message: "attempt 1 failed" }),
    });
    expect(pauses[0].durableExecutionArn).toEqual(expect.any(String));
    expect(pauses[0].stepId).toBe(runner.getOperation("flaky").getId());

    await runner.resumeExecution();
    const result = await execution;

    expect(result.getResult()).toBe("done");
    expect(pauses).toHaveLength(1);
  }, 30000);

  it("runs the waitForCallback submitter hook once after the pause", async () => {
    const pauses: StepPauseInfo[] = [];
    let submitAttempts = 0;

    const runner = new LocalDurableTestRunner({
      handlerFunction: withDurableExecution(
        async (_event: unknown, context: DurableContext) =>
          context.waitForCallback<string>(
            "approval",
            async () => {
              submitAttempts++;
              if (submitAttempts === 1) {
                throw new Error("ticket system down");
              }
            },
            {
              retryStrategy: () => ({ shouldRetry: true, pause: true }),
              onPause: (info) => {
                pauses.push(info);
              },
            },
          ),
      ),
    });

    const execution = runner.run({ payload: {} });

    await vi.waitFor(() => expect(pauses).toHaveLength(1), { timeout: 5000 });
    expect(await settlesSoon(execution)).toBe(false);
    expect(pauses[0]).toMatchObject({
      stepName: undefined,
      attempt: 1,
      error: expect.objectContaining({ message: "ticket system down" }),
    });

    await runner.resumeExecution();
    const approval = runner.getOperation("approval");
    await approval.waitForData(WaitingOperationStatus.STARTED);
    await vi.waitFor(() => expect(submitAttempts).toBe(2), { timeout: 5000 });
    await approval.sendCallbackSuccess("approved");
    const result = await execution;

    expect(result.getResult()).toBe("approved");
    expect(pauses).toHaveLength(1);
  }, 30000);
});
