// A map item that is still sending its job when the batch completes early
// must stop its request. Without the step signal, the request step keeps
// sending, and the invocation cannot suspend.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DurableContext,
  withDurableExecution,
} from "@aws/durable-execution-sdk-js";
import { LocalDurableTestRunner } from "@aws/durable-execution-sdk-js-testing";
import { microvm } from "..";
import { baseConfig, FakeEndpoint, FakeMicrovmsClient } from "./fakes";

beforeAll(() =>
  LocalDurableTestRunner.setupTestEnvironment({ skipTime: true }),
);
afterAll(() => LocalDurableTestRunner.teardownTestEnvironment());

describe("microvm request step in an abandoned map item", () => {
  it("aborts its in-flight request when the map completes early", async () => {
    const client = new FakeMicrovmsClient();
    const endpoint = new FakeEndpoint();
    // The slow item's first request never answers.
    endpoint.responses = ["hang"];
    let requestSignal: AbortSignal | undefined;
    // The fast item finishes only after the slow item's request is in flight.
    let requestStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      requestStarted = resolve;
    });
    const fetchFn = ((url: string, init: RequestInit) => {
      requestSignal ??= init.signal ?? undefined;
      requestStarted();
      return endpoint.fetch(url, init);
    }) as typeof fetch;

    const runner = new LocalDurableTestRunner({
      handlerFunction: withDurableExecution(
        async (_event: unknown, context: DurableContext) => {
          const batch = await context.map(
            "race",
            ["fast", "slow"],
            async (ctx, item) => {
              if (item === "fast") {
                return ctx.step("quick", async () => {
                  await started;
                  return "fast";
                });
              }
              return microvm(
                ctx,
                "slow",
                {},
                {
                  ...baseConfig(client),
                  fetch: fetchFn,
                  request: { path: "/job" },
                },
              );
            },
            { completionConfig: { minSuccessful: 1 } },
          );
          return batch.getResults();
        },
      ),
    }) as LocalDurableTestRunner<unknown>;

    const execution = await runner.run({ payload: {} });

    expect(execution.getResult()).toEqual(["fast"]);
    expect(requestSignal?.aborted).toBe(true);
    // The abandoned item sent its one request and no retry.
    expect(endpoint.requests).toHaveLength(1);
  });
});
