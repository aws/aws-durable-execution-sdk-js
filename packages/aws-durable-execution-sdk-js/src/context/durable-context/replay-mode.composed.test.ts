import { describe, it, expect } from "vitest";
import { createTestDurableContext } from "../../testing/create-test-durable-context";
import { DurableExecutionMode } from "../../types";
import { OperationStatus, OperationType } from "../../types/wire";
import { hashId } from "../../utils/step-id-utils/step-id-utils";
import { CallbackTimeoutError } from "../../errors/durable-error/durable-error";
import { runWithContext } from "../../utils/context-tracker/context-tracker";
import type { DurableContext, DurableLogger } from "../../types";

type Op = Record<string, unknown>;

const op = (
  id: string,
  type: OperationType,
  status: OperationStatus,
  extra: Op = {},
): Op => ({
  Id: hashId(id),
  Type: type,
  StartTimestamp: new Date(),
  Status: status,
  ...extra,
});

/**
 * Runs `fn` as the root of a replayed invocation with the given records, and
 * returns the lines that the replay-aware logger forwarded.
 */
const replayRoot = async (
  records: Op[],
  fn: (context: DurableContext<DurableLogger>) => Promise<unknown>,
): Promise<string[]> => {
  const lines: string[] = [];
  const record = (message: unknown): void => {
    lines.push(String(message));
  };
  const { context } = createTestDurableContext({
    durableExecutionMode: DurableExecutionMode.ReplayMode,
    existingOperations: records as never,
  });
  context.configureLogger({
    customLogger: { info: record, warn: record, error: record, debug: record },
  });
  await runWithContext(
    "root",
    undefined,
    () => fn(context),
    undefined,
    DurableExecutionMode.ReplayMode,
  );
  return lines;
};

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

describe("root logs on replay", () => {
  it("does not repeat lines after a caught callback timeout", async () => {
    const lines = await replayRoot(
      [
        op("1", OperationType.CALLBACK, OperationStatus.TIMED_OUT, {
          SubType: "Callback",
          CallbackDetails: { CallbackId: "cb-1" },
        }),
        op("2", OperationType.WAIT, OperationStatus.SUCCEEDED, {
          SubType: "Wait",
          Name: "w1",
        }),
      ],
      async (context) => {
        const [promise] = await context.createCallback<string>();
        context.logger.info("L0 before callback");
        try {
          await promise;
        } catch {
          context.logger.info("L1 caught");
        }
        context.logger.info("L2 after callback");
        await context.wait("w1", { seconds: 1 });
        context.logger.info("L3 after w1");
      },
    );

    expect(lines).toEqual(["L3 after w1"]);
  });

  it("stays in replay after an early pending callback while later operations have records", async () => {
    const lines = await replayRoot(
      [
        op("1", OperationType.CALLBACK, OperationStatus.STARTED, {
          SubType: "Callback",
          Name: "callback",
          CallbackDetails: { CallbackId: "cb-1" },
        }),
        op("2", OperationType.STEP, OperationStatus.SUCCEEDED, {
          SubType: "Step",
          Name: "before-wait",
          StepDetails: { Result: "1" },
        }),
        op("3", OperationType.WAIT, OperationStatus.SUCCEEDED, {
          SubType: "Wait",
          Name: "wait",
        }),
      ],
      async (context) => {
        await context.createCallback<string>("callback");
        context.logger.info("callback created");
        await context.step("before-wait", async () => 2);
        context.logger.info("before-wait done");
        await context.wait("wait", { seconds: 1 });
        context.logger.info("after wait");
      },
    );

    expect(lines).toEqual(["after wait"]);
  });
});
