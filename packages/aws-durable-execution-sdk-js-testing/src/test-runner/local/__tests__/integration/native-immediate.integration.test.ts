import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import {
  DurableContext,
  withDurableExecution,
} from "@aws/durable-execution-sdk-js";
import { LocalDurableTestRunner } from "../../local-durable-test-runner";

const require = createRequire(import.meta.url);
const nodeTimers = require("node:timers") as typeof import("node:timers");
const nodeTimerPromises =
  require("node:timers/promises") as typeof import("node:timers/promises");

const nativeDate = Date;
const nativeSetTimeout = setTimeout;
const nativeSetInterval = setInterval;
const nativeSetImmediate = setImmediate;
const nativeClearImmediate = clearImmediate;
const nativeNodeSetImmediate = nodeTimers.setImmediate;
const nativeNodeClearImmediate = nodeTimers.clearImmediate;
const nativePromiseSetImmediate = nodeTimerPromises.setImmediate;

const waitForNativeImmediate = (): Promise<void> =>
  new Promise((resolve) => nativeSetImmediate(resolve));

let environmentReady = false;

async function setupSkipTime(): Promise<void> {
  await LocalDurableTestRunner.setupTestEnvironment({ skipTime: true });
  environmentReady = true;
}

afterEach(async () => {
  if (environmentReady) {
    environmentReady = false;
    await LocalDurableTestRunner.teardownTestEnvironment();
  }
});

describe("skip-time native immediate behavior", () => {
  it("keeps every immediate API native through a default checkpoint", async () => {
    await setupSkipTime();

    expect(setImmediate).toBe(nativeSetImmediate);
    expect(clearImmediate).toBe(nativeClearImmediate);
    expect(nodeTimers.setImmediate).toBe(nativeNodeSetImmediate);
    expect(nodeTimers.clearImmediate).toBe(nativeNodeClearImmediate);
    expect(nodeTimerPromises.setImmediate).toBe(nativePromiseSetImmediate);

    const handler = withDurableExecution(
      async (_event: unknown, context: DurableContext) =>
        context.step("checkpoint", async () => "saved"),
    );
    const runner = new LocalDurableTestRunner({
      handlerFunction: handler,
    });
    const result = await runner.run();

    expect(result.getResult()).toBe("saved");
    expect(runner.getOperation("checkpoint").getStatus()).toBe("SUCCEEDED");
  });

  // Drains exactly the two levels that `teardownTestEnvironment` drains.
  // Immediates nested deeper than that are a known, documented gap.
  it("drains pending and nested immediates before teardown", async () => {
    await setupSkipTime();
    let nextEnvironmentActive = false;
    const callbackEnvironments: boolean[] = [];
    setImmediate(() => {
      callbackEnvironments.push(nextEnvironmentActive);
      setImmediate(() => {
        callbackEnvironments.push(nextEnvironmentActive);
      });
    });

    environmentReady = false;
    await LocalDurableTestRunner.teardownTestEnvironment();
    expect(callbackEnvironments).toEqual([false, false]);

    await setupSkipTime();
    nextEnvironmentActive = true;
    await waitForNativeImmediate();
    await waitForNativeImmediate();

    expect(callbackEnvironments).toEqual([false, false]);
  });

  it("keeps Date, timeouts, and intervals on the fake clock", async () => {
    await setupSkipTime();

    expect(Date).not.toBe(nativeDate);
    expect(setTimeout).not.toBe(nativeSetTimeout);
    expect(setInterval).not.toBe(nativeSetInterval);

    const startedAt = Date.now();
    let ticks = 0;
    const interval = setInterval(() => {
      ticks++;
    }, 20);
    await new Promise((resolve) => setTimeout(resolve, 80));
    clearInterval(interval);

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(80);
    expect(ticks).toBeGreaterThanOrEqual(4);
  });
});
