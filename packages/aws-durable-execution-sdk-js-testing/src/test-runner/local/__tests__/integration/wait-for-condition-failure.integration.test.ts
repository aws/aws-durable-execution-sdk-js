import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createWaitStrategy,
  type DurableContext,
  withDurableExecution,
} from "@aws/durable-execution-sdk-js";
import { LocalDurableTestRunner } from "../../local-durable-test-runner";

describe("waitForCondition failure while a sibling step runs", () => {
  beforeAll(() => LocalDurableTestRunner.setupTestEnvironment());
  afterAll(() => LocalDurableTestRunner.teardownTestEnvironment());

  it("sends one FAIL and lets the caller catch the error", async () => {
    // The sibling step keeps an operation EXECUTING, so the retry wait runs
    // in the same invocation. maxAttempts: 2 then fails attempt 2.
    const handler = withDurableExecution(
      async (_event: unknown, context: DurableContext) => {
        const long = context.step("long", async () => {
          await new Promise((resolve) => setTimeout(resolve, 4000));
          return "done";
        });
        try {
          await context.waitForCondition(
            "poll",
            async (state: number) => state + 1,
            {
              initialState: 0,
              waitStrategy: createWaitStrategy<number>({
                maxAttempts: 2,
                initialDelay: { seconds: 1 },
                shouldContinuePolling: () => true,
              }),
            },
          );
        } catch {
          await long;
          return "caught";
        }
        return "not reached";
      },
    );

    const runner = new LocalDurableTestRunner({ handlerFunction: handler });
    const execution = await runner.run();

    expect(execution.getResult()).toBe("caught");
    // The test server rejects a second terminal update for the operation, so
    // a duplicate FAIL would have failed the execution instead.
    expect(runner.getOperation("poll").getStatus()).toBe("FAILED");
  }, 30000);
});
