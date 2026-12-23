import { describe, it, expect, type Mock } from "vitest";
import { createTestDurableContext } from "../../testing/create-test-durable-context";
import { DurableExecutionMode, NestingType } from "../../types";
import { OperationStatus, OperationType } from "../../types/wire";
import { hashId } from "../../utils/step-id-utils/step-id-utils";
import { CallbackTimeoutError } from "../../errors/durable-error/durable-error";
import {
  runWithContext,
  runWithRootContext,
} from "../../utils/context-tracker/context-tracker";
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
  updatedIds?: string[],
  pendingWaitIds?: string[],
): Promise<string[]> => {
  const lines: string[] = [];
  const record = (message: unknown): void => {
    lines.push(String(message));
  };
  const { context } = createTestDurableContext({
    durableExecutionMode: DurableExecutionMode.ReplayMode,
    existingOperations: records as never,
    ...(updatedIds !== undefined && {
      updatedOperationIds: updatedIds.map((id) => hashId(id)),
    }),
  });
  if (pendingWaitIds !== undefined) {
    const checkpoint = (
      context as unknown as {
        checkpoint: { waitForStatusChange: Mock };
      }
    ).checkpoint;
    checkpoint.waitForStatusChange.mockImplementation((stepId: string) =>
      pendingWaitIds.includes(stepId)
        ? new Promise<void>(() => {})
        : Promise.resolve(),
    );
  }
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
      ["2"],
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
      ["3"],
    );

    expect(lines).toEqual(["after wait"]);
  });

  it("does not repeat lines between a finished callback's creation and its await", async () => {
    const lines = await replayRoot(
      [
        op("1", OperationType.CALLBACK, OperationStatus.SUCCEEDED, {
          SubType: "Callback",
          Name: "approval",
          CallbackDetails: { CallbackId: "cb-1", Result: "ok" },
        }),
      ],
      async (context) => {
        const [approval] = await context.createCallback<string>("approval");
        context.logger.info("approval requested");
        await approval;
        context.logger.info("final");
      },
      ["1"],
    );

    expect(lines).toEqual(["final"]);
  });

  it("does not repeat lines between a finished wait's creation and its await", async () => {
    const lines = await replayRoot(
      [
        op("1", OperationType.WAIT, OperationStatus.SUCCEEDED, {
          SubType: "Wait",
          Name: "w",
        }),
      ],
      async (context) => {
        const wait = context.wait("w", { seconds: 5 });
        context.logger.info("x");
        await wait;
        context.logger.info("y");
      },
      ["1"],
    );

    expect(lines).toEqual(["y"]);
  });

  it("does not repeat lines between a finished invoke's creation and its await", async () => {
    const lines = await replayRoot(
      [
        op("1", OperationType.CHAINED_INVOKE, OperationStatus.SUCCEEDED, {
          SubType: "ChainedInvoke",
          Name: "call",
          ChainedInvokeDetails: { Result: "1" },
        }),
      ],
      async (context) => {
        const call = context.invoke("call", "target-fn", {});
        context.logger.info("x");
        await call;
        context.logger.info("y");
      },
      ["1"],
    );

    expect(lines).toEqual(["y"]);
  });

  it("ends replay at the await of a wait that finished between invocations", async () => {
    // Invocation 1: the wait was pending, the step ran, "x" was logged, and
    // the invocation stopped at `await wait`. So "y" and "z" are new.
    const lines = await replayRoot(
      [
        op("1", OperationType.WAIT, OperationStatus.SUCCEEDED, {
          SubType: "Wait",
          Name: "w",
        }),
        op("2", OperationType.STEP, OperationStatus.SUCCEEDED, {
          SubType: "Step",
          Name: "s",
          StepDetails: { Result: "1" },
        }),
      ],
      async (context) => {
        const wait = context.wait("w", { seconds: 5 });
        const step = context.step("s", async () => 1);
        context.logger.info("x");
        await wait;
        context.logger.info("y");
        await step;
        context.logger.info("z");
      },
      ["1"],
    );

    expect(lines).toEqual(["y", "z"]);
  });

  it("stays in replay at the await of a wait that finished inside the earlier invocation", async () => {
    // Invocation 1: the wait finished while it ran, so it logged "x" and "y"
    // and stopped at `await approval`. Only "z" is new.
    const lines = await replayRoot(
      [
        op("1", OperationType.WAIT, OperationStatus.SUCCEEDED, {
          SubType: "Wait",
          Name: "w",
        }),
        op("2", OperationType.CALLBACK, OperationStatus.SUCCEEDED, {
          SubType: "Callback",
          Name: "approval",
          CallbackDetails: { CallbackId: "cb-1", Result: "ok" },
        }),
      ],
      async (context) => {
        const wait = context.wait("w", { seconds: 1 });
        const [approval] = await context.createCallback<string>("approval");
        context.logger.info("x");
        await wait;
        context.logger.info("y");
        await approval;
        context.logger.info("z");
      },
      ["2"],
    );

    expect(lines).toEqual(["z"]);
  });

  it("writes the line after a callback awaited after a replayed step", async () => {
    const lines = await replayRoot(
      [
        op("1", OperationType.CALLBACK, OperationStatus.SUCCEEDED, {
          SubType: "Callback",
          Name: "manager-approval",
          CallbackDetails: { CallbackId: "cb-1", Result: "yes" },
        }),
        op("2", OperationType.STEP, OperationStatus.SUCCEEDED, {
          SubType: "Step",
          Name: "send-approval-email",
          StepDetails: { Result: "1" },
        }),
      ],
      async (context) => {
        const [approval] =
          await context.createCallback<string>("manager-approval");
        await context.step("send-approval-email", async () => 1);
        context.logger.info("approval requested");
        await approval;
        context.logger.info("final: decision received");
      },
      ["1"],
    );

    expect(lines).toEqual(["final: decision received"]);
  });

  it("writes the line after a wait awaited after a replayed step", async () => {
    const lines = await replayRoot(
      [
        op("1", OperationType.WAIT, OperationStatus.SUCCEEDED, {
          SubType: "Wait",
          Name: "timer",
        }),
        op("2", OperationType.STEP, OperationStatus.SUCCEEDED, {
          SubType: "Step",
          Name: "work",
          StepDetails: { Result: "1" },
        }),
      ],
      async (context) => {
        const timer = context.wait("timer", { seconds: 5 });
        await context.step("work", async () => 1);
        context.logger.info("work done");
        await timer;
        context.logger.info("final");
      },
      ["1"],
    );

    expect(lines).toEqual(["final"]);
  });
});

describe("virtual child context logs on replay", () => {
  const item = async (
    context: DurableContext<DurableLogger>,
  ): Promise<void> => {
    await context.runInChildContext(
      "item",
      async (child) => {
        child.logger.info("start");
        await child.step("charge", async () => 1);
        child.logger.info("mid");
        await child.wait("hold", { seconds: 60 });
        child.logger.info("end");
      },
      { virtualContext: true },
    );
  };
  const itemRecords = [
    op("1-1", OperationType.STEP, OperationStatus.SUCCEEDED, {
      SubType: "Step",
      Name: "charge",
      StepDetails: { Result: "1" },
    }),
    op("1-2", OperationType.WAIT, OperationStatus.SUCCEEDED, {
      SubType: "Wait",
      Name: "hold",
    }),
  ];

  it("writes only the lines after the point where the earlier invocation stopped", async () => {
    const lines = await replayRoot(itemRecords, item, ["1-2"]);

    expect(lines).toEqual(["end"]);
  });

  it("uses the old next-operation check when UpdatedOperationIds is absent", async () => {
    const lines = await replayRoot(itemRecords, item);

    expect(lines).toEqual(["end"]);
  });

  it("does not repeat the outer start when the first operation is a nested virtual context", async () => {
    const lines = await replayRoot(
      [
        op("1-1-1", OperationType.STEP, OperationStatus.SUCCEEDED, {
          SubType: "Step",
          Name: "charge",
          StepDetails: { Result: "1" },
        }),
        op("1-1-2", OperationType.WAIT, OperationStatus.SUCCEEDED, {
          SubType: "Wait",
          Name: "hold",
        }),
      ],
      async (context) => {
        await context.runInChildContext(
          "outer",
          async (outer) => {
            context.logger.info("outer start");
            await outer.runInChildContext(
              "inner",
              async (inner) => {
                await inner.step("charge", async () => 1);
                await inner.wait("hold", { seconds: 60 });
                context.logger.info("inner end");
              },
              { virtualContext: true },
            );
          },
          { virtualContext: true },
        );
      },
      ["1-1-2"],
    );

    expect(lines).toEqual(["inner end"]);
  });

  it.each([undefined, ["1-1-2"]])(
    "writes the virtual parent's line after a nested virtual child resumes (updated IDs %s)",
    async (updatedIds) => {
      const lines = await replayRoot(
        [
          op("1-1-1", OperationType.STEP, OperationStatus.SUCCEEDED, {
            SubType: "Step",
            Name: "s",
            StepDetails: { Result: "1" },
          }),
          op("1-1-2", OperationType.WAIT, OperationStatus.SUCCEEDED, {
            SubType: "Wait",
            Name: "w",
          }),
        ],
        async (context) => {
          await context.runInChildContext(
            "outer",
            async (outer) => {
              await outer.runInChildContext(
                "inner",
                async (inner) => {
                  await inner.step("s", async () => 1);
                  await inner.wait("w", { seconds: 1 });
                  inner.logger.info("inner end");
                },
                { virtualContext: true },
              );
              outer.logger.info("outer after inner");
            },
            { virtualContext: true },
          );
          context.logger.info("root after outer");
        },
        updatedIds,
      );

      expect(lines).toEqual([
        "inner end",
        "outer after inner",
        "root after outer",
      ]);
    },
  );

  const flatMap =
    (maxConcurrency?: number) =>
    async (context: DurableContext<DurableLogger>): Promise<void> => {
      await context.map(
        "items",
        [0, 1],
        async (child, item) => {
          if (item === 0) {
            await child.wait("hold", { seconds: 60 });
            context.logger.info("item0 end");
          } else {
            context.logger.info("item1 line");
          }
          return item;
        },
        { nesting: NestingType.FLAT, maxConcurrency },
      );
    };
  const mapRecords = [
    op("1", OperationType.CONTEXT, OperationStatus.STARTED, {
      SubType: "Map",
      Name: "items",
    }),
    op("1-1-1", OperationType.WAIT, OperationStatus.SUCCEEDED, {
      SubType: "Wait",
      Name: "hold",
    }),
  ];

  it("does not repeat a FLAT item with no operation after an earlier item resumes", async () => {
    const lines = await replayRoot(mapRecords, flatMap(), ["1-1-1"]);

    expect(lines).toEqual(["item0 end"]);
  });

  it("writes a FLAT item with no operation that may not have started before", async () => {
    // With one item at a time, item 1 had not started when item 0 waited.
    const lines = await replayRoot(mapRecords, flatMap(1), ["1-1-1"]);

    expect(lines).toEqual(["item0 end", "item1 line"]);
  });

  it("does not repeat FLAT items with no operation that started within the limit", async () => {
    const lines = await replayRoot(
      mapRecords,
      async (context) => {
        await context.map(
          "items",
          [0, 1, 2],
          async (child, item) => {
            if (item === 0) {
              await child.wait("hold", { seconds: 60 });
              context.logger.info("item0 end");
            } else {
              context.logger.info(`item${item} line`);
            }
            return item;
          },
          { nesting: NestingType.FLAT, maxConcurrency: 2 },
        );
      },
      ["1-1-1"],
    );

    // Items 0 and 1 started together. Item 2 started when item 1 finished,
    // inside the earlier invocation too, but no record shows it, so it is
    // written again.
    expect(lines).toEqual(["item0 end", "item2 line"]);
  });

  it("does not repeat lines of virtual contexts nested three levels deep", async () => {
    const lines = await replayRoot(
      [
        op("1-1-1-1", OperationType.STEP, OperationStatus.SUCCEEDED, {
          SubType: "Step",
          Name: "s",
          StepDetails: { Result: "1" },
        }),
        op("1-2", OperationType.WAIT, OperationStatus.SUCCEEDED, {
          SubType: "Wait",
          Name: "w",
        }),
      ],
      async (context) => {
        await context.runInChildContext(
          "outer",
          async (outer) => {
            const mid = outer.runInChildContext(
              "mid",
              async (midCtx) => {
                await midCtx.runInChildContext(
                  "inner",
                  async (inner) => {
                    await inner.step("s", async () => 1);
                  },
                  { virtualContext: true },
                );
                midCtx.logger.info("mid after");
              },
              { virtualContext: true },
            );
            outer.logger.info("between");
            await mid;
            await outer.wait("w", { seconds: 1 });
            outer.logger.info("end");
          },
          { virtualContext: true },
        );
      },
      ["1-2"],
    );

    // "between" is not repeated. "mid after" is: when the inner context
    // settles, mid's next operation has no record, and mid cannot see that
    // its parent went on to a recorded operation. Replay errs toward writing
    // a line again rather than dropping a new one. Main repeats all three.
    expect(lines).toEqual(["mid after", "end"]);
  });
});

describe("root logs after a final status other than success or failure", () => {
  it.each([
    [OperationType.CALLBACK, OperationStatus.STOPPED],
    [OperationType.CALLBACK, OperationStatus.CANCELLED],
    [OperationType.WAIT, OperationStatus.CANCELLED],
    [OperationType.CHAINED_INVOKE, OperationStatus.CANCELLED],
  ])("ends replay at the await of a %s that is %s", async (type, status) => {
    const lines = await replayRoot(
      [
        op("1", type, status, {
          SubType:
            type === OperationType.CALLBACK
              ? "Callback"
              : type === OperationType.WAIT
                ? "Wait"
                : "ChainedInvoke",
          Name: "op",
          CallbackDetails: { CallbackId: "cb-1" },
        }),
      ],
      async (context) => {
        const pending =
          type === OperationType.CALLBACK
            ? context.createCallback<string>("op").then(([promise]) => promise)
            : type === OperationType.WAIT
              ? context.wait("op", { seconds: 1 })
              : context.invoke("op", "target-fn", {});
        context.logger.info("x");
        try {
          await pending;
        } catch {
          context.logger.info("caught");
        }
        context.logger.info("after");
      },
      ["1"],
    );

    expect(lines).toEqual(
      type === OperationType.WAIT ? ["after"] : ["caught", "after"],
    );
  });
});

describe("root logs after an operation that resumes in this invocation", () => {
  const laterStep = op("2", OperationType.STEP, OperationStatus.SUCCEEDED, {
    SubType: "Step",
    Name: "b",
    StepDetails: { Result: "2" },
  });

  it("ends replay at the await of a step that retries now", async () => {
    const lines = await replayRoot(
      [
        op("1", OperationType.STEP, OperationStatus.PENDING, {
          SubType: "Step",
          Name: "a",
          StepDetails: { Attempt: 1 },
        }),
        laterStep,
      ],
      async (context) => {
        const a = context.step("a", async () => 1);
        const b = context.step("b", async () => 2);
        await a;
        await b;
        context.logger.info("after both");
      },
    );

    expect(lines).toEqual(["after both"]);
  });

  it("ends replay at the await of a waitForCondition that retries now", async () => {
    const lines = await replayRoot(
      [
        op("1", OperationType.STEP, OperationStatus.PENDING, {
          SubType: "WaitForCondition",
          Name: "a",
          StepDetails: { Attempt: 1 },
        }),
        laterStep,
      ],
      async (context) => {
        const a = context.waitForCondition(
          "a",
          async (state: number) => state,
          {
            initialState: 0,
            waitStrategy: () => ({ shouldContinue: false }),
          },
        );
        const b = context.step("b", async () => 2);
        await a;
        await b;
        context.logger.info("after both");
      },
    );

    expect(lines).toEqual(["after both"]);
  });

  it("stays in replay at the await of a step that finished in the earlier invocation", async () => {
    // Invocation 1 ran the step, logged "x" and "y", and stopped at
    // `await approval`. Only "z" is new.
    const lines = await replayRoot(
      [
        op("1", OperationType.STEP, OperationStatus.SUCCEEDED, {
          SubType: "Step",
          Name: "s",
          StepDetails: { Result: "1" },
        }),
        op("2", OperationType.CALLBACK, OperationStatus.SUCCEEDED, {
          SubType: "Callback",
          Name: "approval",
          CallbackDetails: { CallbackId: "cb-1", Result: "ok" },
        }),
      ],
      async (context) => {
        const step = context.step("s", async () => 1);
        const [approval] = await context.createCallback<string>("approval");
        context.logger.info("x");
        await step;
        context.logger.info("y");
        await approval;
        context.logger.info("z");
      },
      ["2"],
    );

    expect(lines).toEqual(["z"]);
  });
});

describe("root logs after an operation that finished inside the earlier invocation", () => {
  type Start = (context: DurableContext<DurableLogger>) => Promise<unknown>;
  const cases: [string, Op, Start][] = [
    [
      "failed step",
      op("1", OperationType.STEP, OperationStatus.FAILED, {
        SubType: "Step",
        Name: "first",
        StepDetails: { Error: { ErrorType: "Error", ErrorMessage: "no" } },
      }),
      (context) => context.step("first", async () => 1),
    ],
    [
      "succeeded waitForCondition",
      op("1", OperationType.STEP, OperationStatus.SUCCEEDED, {
        SubType: "WaitForCondition",
        Name: "first",
        StepDetails: { Result: "1" },
      }),
      (context) =>
        context.waitForCondition("first", async (state: number) => state, {
          initialState: 0,
          waitStrategy: () => ({ shouldContinue: false }),
        }),
    ],
    [
      "failed waitForCondition",
      op("1", OperationType.STEP, OperationStatus.FAILED, {
        SubType: "WaitForCondition",
        Name: "first",
        StepDetails: { Error: { ErrorType: "Error", ErrorMessage: "no" } },
      }),
      (context) =>
        context.waitForCondition("first", async (state: number) => state, {
          initialState: 0,
          waitStrategy: () => ({ shouldContinue: false }),
        }),
    ],
    [
      "succeeded invoke",
      op("1", OperationType.CHAINED_INVOKE, OperationStatus.SUCCEEDED, {
        SubType: "ChainedInvoke",
        Name: "first",
        ChainedInvokeDetails: { Result: "1" },
      }),
      (context) => context.invoke("first", "target-fn", {}),
    ],
    [
      "succeeded callback",
      op("1", OperationType.CALLBACK, OperationStatus.SUCCEEDED, {
        SubType: "Callback",
        Name: "first",
        CallbackDetails: { CallbackId: "cb-0", Result: "ok" },
      }),
      async (context) => {
        const [promise] = await context.createCallback<string>("first");
        return promise;
      },
    ],
  ];

  it.each(cases)(
    "does not repeat the line after a %s",
    async (_, record, start) => {
      // Invocation 1 finished the first operation, logged "x" and "y", and
      // stopped at `await approval`. Only "z" is new.
      const lines = await replayRoot(
        [
          record,
          op("2", OperationType.CALLBACK, OperationStatus.SUCCEEDED, {
            SubType: "Callback",
            Name: "approval",
            CallbackDetails: { CallbackId: "cb-1", Result: "ok" },
          }),
        ],
        async (context) => {
          const first = start(context);
          first.catch(() => {});
          const [approval] = await context.createCallback<string>("approval");
          context.logger.info("x");
          try {
            await first;
          } catch {
            // The recorded failure is part of the replayed flow.
          }
          context.logger.info("y");
          await approval;
          context.logger.info("z");
        },
        ["2"],
      );

      expect(lines).toEqual(["z"]);
    },
  );
});

describe("review regressions on the replay-mode changes", () => {
  it("writes lines after an awaited wait-for-callback child that was unfinished", async () => {
    const lines = await replayRoot(
      [
        op("1", OperationType.CONTEXT, OperationStatus.STARTED, {
          SubType: "WaitForCallback",
          Name: "approval",
        }),
        op("1-1", OperationType.CALLBACK, OperationStatus.SUCCEEDED, {
          SubType: "Callback",
          CallbackDetails: { CallbackId: "cb-1", Result: "yes" },
        }),
        op("1-2", OperationType.STEP, OperationStatus.SUCCEEDED, {
          SubType: "Step",
          StepDetails: { Result: "null" },
        }),
        op("2", OperationType.STEP, OperationStatus.SUCCEEDED, {
          SubType: "Step",
          Name: "notify",
          StepDetails: { Result: "1" },
        }),
      ],
      async (context) => {
        const approval = context.waitForCallback<string>(
          "approval",
          async () => {},
        );
        await context.step("notify", async () => 1);
        context.logger.info("x");
        const decision = await approval;
        context.logger.info(`decision ${decision}`);
      },
      ["1-1"],
    );

    expect(lines).toEqual(["x", "decision yes"]);
  });

  it("writes lines after an awaited child context that was unfinished", async () => {
    const lines = await replayRoot(
      [
        op("1", OperationType.CONTEXT, OperationStatus.STARTED, {
          SubType: "RunInChildContext",
          Name: "child",
        }),
        op("1-1", OperationType.WAIT, OperationStatus.SUCCEEDED, {
          SubType: "Wait",
          Name: "hold",
        }),
        op("2", OperationType.STEP, OperationStatus.SUCCEEDED, {
          SubType: "Step",
          Name: "notify",
          StepDetails: { Result: "1" },
        }),
      ],
      async (context) => {
        const child = context.runInChildContext("child", async (childCtx) => {
          await childCtx.wait("hold", { seconds: 1 });
        });
        await context.step("notify", async () => 1);
        context.logger.info("x");
        await child;
        context.logger.info("after child");
      },
    );

    expect(lines).toEqual(["x", "after child"]);
  });

  it("uses the resumed virtual child's live mode for the outer logger", async () => {
    const lines = await replayRoot(
      [
        op("1-1", OperationType.STEP, OperationStatus.SUCCEEDED, {
          SubType: "Step",
          Name: "charge",
          StepDetails: { Result: "1" },
        }),
        op("1-2", OperationType.WAIT, OperationStatus.SUCCEEDED, {
          SubType: "Wait",
          Name: "hold",
        }),
      ],
      async (context) => {
        await context.runInChildContext(
          "item",
          async (child) => {
            await child.step("charge", async () => 1);
            await child.wait("hold", { seconds: 60 });
            context.logger.info("outer end");
          },
          { virtualContext: true },
        );
      },
      ["1-2"],
    );

    expect(lines).toEqual(["outer end"]);
  });

  it("writes a child logger used while the root context is active", async () => {
    const lines: string[] = [];
    const record = (message: unknown): void => {
      lines.push(String(message));
    };
    const { context, executionContext } = createTestDurableContext({
      durableExecutionMode: DurableExecutionMode.ExecutionMode,
    });
    context.configureLogger({
      customLogger: {
        info: record,
        warn: record,
        error: record,
        debug: record,
      },
    });
    let childContext: DurableContext<DurableLogger> | undefined;

    await runWithRootContext(
      {
        executionArn: executionContext.durableExecutionArn,
        requestId: executionContext.requestId,
      },
      async () => {
        await context.runInChildContext("c", async (child) => {
          childContext = child;
        });
        childContext?.logger.info("leaked child line");
      },
    );

    expect(lines).toEqual(["leaked child line"]);
  });

  it.each([undefined, ["not-the-wait"]])(
    "writes after a finished wait when UpdatedOperationIds is %s",
    async (updatedIds) => {
      const lines = await replayRoot(
        [
          op("1", OperationType.WAIT, OperationStatus.SUCCEEDED, {
            SubType: "Wait",
            Name: "w",
          }),
        ],
        async (context) => {
          await context.wait("w", { seconds: 1 });
          context.logger.info("after wait");
        },
        updatedIds,
      );

      expect(lines).toEqual(["after wait"]);
    },
  );

  it.each([undefined, ["not-the-callback"]])(
    "writes after a finished callback when UpdatedOperationIds is %s",
    async (updatedIds) => {
      const lines = await replayRoot(
        [
          op("1", OperationType.CALLBACK, OperationStatus.SUCCEEDED, {
            SubType: "Callback",
            CallbackDetails: { CallbackId: "cb-1", Result: "ok" },
          }),
        ],
        async (context) => {
          const [callback] = await context.createCallback<string>();
          await callback;
          context.logger.info("after callback");
        },
        updatedIds,
      );

      expect(lines).toEqual(["after callback"]);
    },
  );

  it.each([undefined, ["not-the-invoke"]])(
    "writes after a finished invoke when UpdatedOperationIds is %s",
    async (updatedIds) => {
      const lines = await replayRoot(
        [
          op("1", OperationType.CHAINED_INVOKE, OperationStatus.SUCCEEDED, {
            SubType: "ChainedInvoke",
            ChainedInvokeDetails: { Result: "1" },
          }),
        ],
        async (context) => {
          await context.invoke("target-fn", {});
          context.logger.info("after invoke");
        },
        updatedIds,
      );

      expect(lines).toEqual(["after invoke"]);
    },
  );

  it("writes the catch line when a replayed callback fails live", async () => {
    const lines = await replayRoot(
      [
        op("1", OperationType.CALLBACK, OperationStatus.STARTED, {
          SubType: "Callback",
          Name: "cb",
          CallbackDetails: { CallbackId: "cb-1" },
        }),
        op("2", OperationType.STEP, OperationStatus.SUCCEEDED, {
          SubType: "Step",
          Name: "notify",
          StepDetails: { Result: "1" },
        }),
      ],
      async (context) => {
        const [callback] = await context.createCallback<string>("cb");
        await context.step("notify", async () => 1);
        try {
          await callback;
        } catch {
          context.logger.info("caught");
        }
        context.logger.info("after");
      },
    );

    expect(lines).toEqual(["caught", "after"]);
  });

  it("writes the catch line when a replayed invoke fails live", async () => {
    const lines = await replayRoot(
      [
        op("1", OperationType.CHAINED_INVOKE, OperationStatus.STARTED, {
          SubType: "ChainedInvoke",
          Name: "call",
        }),
        op("2", OperationType.STEP, OperationStatus.SUCCEEDED, {
          SubType: "Step",
          Name: "notify",
          StepDetails: { Result: "1" },
        }),
      ],
      async (context) => {
        const invoked = context.invoke("call", "target-fn", {});
        await context.step("notify", async () => 1);
        try {
          await invoked;
        } catch {
          context.logger.info("caught");
        }
        context.logger.info("after");
      },
    );

    expect(lines).toEqual(["caught", "after"]);
  });

  it("writes the line after a wait that reaches an unexpected status live", async () => {
    const lines = await replayRoot(
      [
        op("1", OperationType.WAIT, OperationStatus.STARTED, {
          SubType: "Wait",
          Name: "w",
        }),
        op("2", OperationType.STEP, OperationStatus.SUCCEEDED, {
          SubType: "Step",
          Name: "notify",
          StepDetails: { Result: "1" },
        }),
      ],
      async (context) => {
        const waiting = context.wait("w", { seconds: 1 });
        await context.step("notify", async () => 1);
        await waiting;
        context.logger.info("after wait");
      },
    );

    expect(lines).toEqual(["after wait"]);
  });
});

describe("replay after an unfinished operation and an unlisted wait", () => {
  it.each([undefined, ["3"]])(
    "writes the line after the wait when UpdatedOperationIds is %s",
    async (updatedIds) => {
      const lines = await replayRoot(
        [
          op("1", OperationType.CALLBACK, OperationStatus.STARTED, {
            SubType: "Callback",
            Name: "a",
            CallbackDetails: { CallbackId: "cb-1" },
          }),
          op("2", OperationType.WAIT, OperationStatus.SUCCEEDED, {
            SubType: "Wait",
            Name: "t",
          }),
          op("3", OperationType.STEP, OperationStatus.SUCCEEDED, {
            SubType: "Step",
            Name: "notify",
            StepDetails: { Result: "1" },
          }),
        ],
        async (context) => {
          const [cb] = await context.createCallback<string>("a");
          const t = context.wait("t", { hours: 1 });
          await context.step("notify", async () => 1);
          await Promise.race([cb, t]);
          context.logger.info("escalating");
        },
        updatedIds,
        ["1"],
      );

      expect(lines).toEqual(["escalating"]);
    },
  );
});

describe("replay after an unfinished operation and an unlisted callback or invoke", () => {
  const records = (second: Op): Op[] => [
    op("1", OperationType.CALLBACK, OperationStatus.STARTED, {
      SubType: "Callback",
      Name: "a",
      CallbackDetails: { CallbackId: "cb-1" },
    }),
    second,
    op("3", OperationType.STEP, OperationStatus.SUCCEEDED, {
      SubType: "Step",
      Name: "notify",
      StepDetails: { Result: "1" },
    }),
  ];

  it("writes the line after a finished callback that is not listed", async () => {
    const lines = await replayRoot(
      records(
        op("2", OperationType.CALLBACK, OperationStatus.SUCCEEDED, {
          SubType: "Callback",
          Name: "b",
          CallbackDetails: { CallbackId: "cb-2", Result: '"x"' },
        }),
      ),
      async (context) => {
        const [first] = await context.createCallback<string>("a");
        const [second] = await context.createCallback<string>("b");
        await context.step("notify", async () => 1);
        await Promise.race([first, second]);
        context.logger.info("escalating");
      },
      ["3"],
      ["1"],
    );

    expect(lines).toEqual(["escalating"]);
  });

  it("writes the line after a finished invoke that is not listed", async () => {
    const lines = await replayRoot(
      records(
        op("2", OperationType.CHAINED_INVOKE, OperationStatus.SUCCEEDED, {
          SubType: "ChainedInvoke",
          Name: "inv",
          ChainedInvokeDetails: { Result: '"x"' },
        }),
      ),
      async (context) => {
        const [first] = await context.createCallback<string>("a");
        const invoked = context.invoke("inv", "fn:1", {});
        await context.step("notify", async () => 1);
        await Promise.race([first, invoked]);
        context.logger.info("escalating");
      },
      ["3"],
      ["1"],
    );

    expect(lines).toEqual(["escalating"]);
  });
});

describe("replay after an unfinished operation and an unlisted wait in a child", () => {
  const body = async (
    child: DurableContext<DurableLogger>,
    cb: Promise<unknown>,
  ): Promise<void> => {
    const t = child.wait("t", { hours: 1 });
    await child.step("notify", async () => 1);
    await Promise.race([cb, t]);
    child.logger.info("escalating");
  };

  it("writes the line in a virtual child context", async () => {
    const lines = await replayRoot(
      [
        op("1", OperationType.CALLBACK, OperationStatus.STARTED, {
          SubType: "Callback",
          Name: "a",
          CallbackDetails: { CallbackId: "cb-1" },
        }),
        op("2-1", OperationType.WAIT, OperationStatus.SUCCEEDED, {
          SubType: "Wait",
          Name: "t",
        }),
        op("2-2", OperationType.STEP, OperationStatus.SUCCEEDED, {
          SubType: "Step",
          Name: "notify",
          StepDetails: { Result: "1" },
        }),
      ],
      async (context) => {
        const [cb] = await context.createCallback<string>("a");
        await context.runInChildContext("v", (child) => body(child, cb), {
          virtualContext: true,
        });
      },
      ["2-2"],
      ["1"],
    );

    expect(lines).toEqual(["escalating"]);
  });

  it("writes the line in a FLAT map item", async () => {
    const lines = await replayRoot(
      [
        op("1", OperationType.CALLBACK, OperationStatus.STARTED, {
          SubType: "Callback",
          Name: "a",
          CallbackDetails: { CallbackId: "cb-1" },
        }),
        op("2", OperationType.CONTEXT, OperationStatus.STARTED, {
          SubType: "Map",
          Name: "items",
        }),
        op("2-1-1", OperationType.WAIT, OperationStatus.SUCCEEDED, {
          SubType: "Wait",
          Name: "t",
        }),
        op("2-1-2", OperationType.STEP, OperationStatus.SUCCEEDED, {
          SubType: "Step",
          Name: "notify",
          StepDetails: { Result: "1" },
        }),
      ],
      async (context) => {
        const [cb] = await context.createCallback<string>("a");
        await context.map("items", [0], async (child) => body(child, cb), {
          nesting: NestingType.FLAT,
        });
      },
      ["2-1-2"],
      ["1"],
    );

    expect(lines).toEqual(["escalating"]);
  });
});

describe("replay after an unfinished operation without UpdatedOperationIds", () => {
  it("ends replay at the unfinished operation, as before the next-operation check", async () => {
    const records = [
      op("1", OperationType.CALLBACK, OperationStatus.STARTED, {
        SubType: "Callback",
        Name: "cb",
        CallbackDetails: { CallbackId: "cb-1" },
      }),
      op("2", OperationType.STEP, OperationStatus.SUCCEEDED, {
        SubType: "Step",
        Name: "s",
        StepDetails: { Result: "1" },
      }),
    ];
    const run = async (
      context: DurableContext<DurableLogger>,
    ): Promise<void> => {
      await context.createCallback<string>("cb");
      context.logger.info("after callback");
      await context.step("s", async () => 1);
      context.logger.info("after step");
    };

    // No field: nothing says what the earlier invocation passed, so replay
    // ends at the callback and both lines are written.
    expect(await replayRoot(records, run)).toEqual([
      "after callback",
      "after step",
    ]);
  });
});

describe("FLAT items on their first invocation", () => {
  it("writes item lines when the batch START arrives before the items", async () => {
    const { context, executionContext } = createTestDurableContext();
    const checkpoint = (
      context as unknown as { checkpoint: { checkpoint: Mock } }
    ).checkpoint;
    // Simulate a slow plugin: the batch START response is applied before the
    // batch function starts its items.
    checkpoint.checkpoint.mockImplementation(
      async (stepId: string, operation: { Type?: OperationType }) => {
        if (operation.Type === OperationType.CONTEXT) {
          executionContext._stepData[hashId(stepId)] = {
            Id: hashId(stepId),
            Type: OperationType.CONTEXT,
            StartTimestamp: new Date(),
            Status: OperationStatus.STARTED,
          };
        }
        return { NewExecutionState: undefined };
      },
    );
    const lines: string[] = [];
    context.configureLogger({
      customLogger: {
        info: (message: unknown) => lines.push(String(message)),
        warn: (message: unknown) => lines.push(String(message)),
        error: (message: unknown) => lines.push(String(message)),
        debug: (message: unknown) => lines.push(String(message)),
      },
    });

    await context.map(
      "items",
      [0, 1],
      async (child, item) => {
        child.logger.info(`item${item} line`);
        await child.step(`step-${item}`, async () => item);
        return item;
      },
      { nesting: NestingType.FLAT, maxConcurrency: 2 },
    );

    expect(lines).toEqual(["item0 line", "item1 line"]);
  });

  it("writes item lines when an earlier invocation stopped after the batch START", async () => {
    const lines = await replayRoot(
      [
        op("1", OperationType.CONTEXT, OperationStatus.STARTED, {
          SubType: "Map",
          Name: "items",
        }),
      ],
      async (context) => {
        await context.map(
          "items",
          [0, 1],
          async (child, item) => {
            child.logger.info(`item${item} line`);
            await child.step(`step-${item}`, async () => item);
            return item;
          },
          { nesting: NestingType.FLAT, maxConcurrency: 2 },
        );
      },
    );

    expect([...lines].sort()).toEqual(["item0 line", "item1 line"]);
  });
});
