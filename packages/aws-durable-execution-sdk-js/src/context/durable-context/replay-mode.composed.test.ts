import { describe, it, expect } from "vitest";
import { createTestDurableContext } from "../../testing/create-test-durable-context";
import { DurableExecutionMode } from "../../types";
import { OperationStatus, OperationType } from "../../types/wire";
import { hashId } from "../../utils/step-id-utils/step-id-utils";
import { CallbackTimeoutError } from "../../errors/durable-error/durable-error";

/** Settles with "pending" when `promise` has not settled after a few turns. */
const settleOrPending = async (promise: Promise<unknown>): Promise<string> =>
  Promise.race([
    promise.then(
      () => "resolved",
      (error: unknown) => `rejected:${(error as Error).name}`,
    ),
    new Promise<string>((resolve) => setTimeout(() => resolve("pending"), 50)),
  ]);

describe("replay of a succeeded context that replays its children", () => {
  it("replays a timed-out callback instead of waiting forever", async () => {
    const { context } = createTestDurableContext({
      durableExecutionMode: DurableExecutionMode.ReplaySucceededContext,
      existingOperations: [
        {
          Id: hashId("1"),
          Type: OperationType.CALLBACK,
          SubType: "Callback",
          Name: "approve",
          StartTimestamp: new Date(),
          Status: OperationStatus.TIMED_OUT,
          CallbackDetails: {
            CallbackId: "cb-1",
            Error: { ErrorType: "Timeout", ErrorMessage: "timed out" },
          },
        },
      ] as never,
    });

    const outcome = settleOrPending(
      (async (): Promise<void> => {
        const [promise] = await context.createCallback<string>("approve");
        await promise;
      })(),
    );

    expect(await outcome).toBe(`rejected:${new CallbackTimeoutError("").name}`);
  });

  it("replays a stopped invoke instead of waiting forever", async () => {
    const { context } = createTestDurableContext({
      durableExecutionMode: DurableExecutionMode.ReplaySucceededContext,
      existingOperations: [
        {
          Id: hashId("1"),
          Type: OperationType.CHAINED_INVOKE,
          SubType: "ChainedInvoke",
          Name: "call",
          StartTimestamp: new Date(),
          Status: OperationStatus.STOPPED,
          ChainedInvokeDetails: {
            Error: { ErrorType: "Stopped", ErrorMessage: "stopped" },
          },
        },
      ] as never,
    });

    const outcome = settleOrPending(
      Promise.resolve(context.invoke("call", "target-fn", {})),
    );

    expect(await outcome).toBe("rejected:InvokeError");
  });

  it.each([OperationStatus.STOPPED, OperationStatus.CANCELLED])(
    "replays a %s callback instead of waiting forever",
    async (status) => {
      const { context } = createTestDurableContext({
        durableExecutionMode: DurableExecutionMode.ReplaySucceededContext,
        existingOperations: [
          {
            Id: hashId("1"),
            Type: OperationType.CALLBACK,
            SubType: "Callback",
            Name: "approve",
            StartTimestamp: new Date(),
            Status: status,
            CallbackDetails: { CallbackId: "cb-1" },
          },
        ] as never,
      });

      const outcome = settleOrPending(
        (async (): Promise<void> => {
          const [promise] = await context.createCallback<string>("approve");
          await promise;
        })(),
      );

      expect(await outcome).toBe("rejected:CallbackExternalError");
    },
  );
});
