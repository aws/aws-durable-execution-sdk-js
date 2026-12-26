import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as sdk from "@aws/durable-execution-sdk-js";
import {
  type DurableContext,
  DurableOperationError,
  withDurableExecution,
} from "@aws/durable-execution-sdk-js";
import {
  LocalDurableTestRunner,
  WaitingOperationStatus,
} from "@aws/durable-execution-sdk-js-testing";
import { ValidationException } from "@aws-sdk/client-lambda-microvms";
import {
  MicrovmDeliveryError,
  MicrovmError,
  MicrovmJobFailedError,
  MicrovmLaunchError,
  MicrovmTimeoutError,
  microvm,
  microvmSession,
} from "..";
import {
  baseConfig,
  FakeEndpoint,
  FakeMicrovmsClient,
  metadata,
  throwing,
} from "./fakes";
import { SDK_ERROR_TYPES } from "../errors";

beforeAll(() =>
  LocalDurableTestRunner.setupTestEnvironment({ skipTime: true }),
);
afterAll(() => LocalDurableTestRunner.teardownTestEnvironment());

type Runner = LocalDurableTestRunner<unknown>;

/** What a caller sees of the error. */
interface Seen {
  className: string;
  isMicrovmError: boolean;
  errorType: string;
  message: string;
  errorData?: string;
}

const MICROVM_CLASSES = [
  MicrovmLaunchError,
  MicrovmDeliveryError,
  MicrovmJobFailedError,
  MicrovmTimeoutError,
  MicrovmError,
];

async function see(run: () => Promise<unknown>): Promise<Seen> {
  try {
    await run();
  } catch (error) {
    const e = error as MicrovmError;
    return {
      className:
        MICROVM_CLASSES.find((Class) => e instanceof Class)?.name ??
        e.constructor.name,
      isMicrovmError: e instanceof MicrovmError,
      errorType: e.errorType,
      message: e.message,
      ...(e.errorData !== undefined && { errorData: e.errorData }),
    };
  }
  throw new Error("the operation did not fail");
}

/**
 * Runs an operation that fails. The handler records what it saw in a step,
 * then waits, so the next invocation replays the failed operation from its
 * checkpoint. It returns both views.
 */
function failingRunner(
  operation: (context: DurableContext) => Promise<unknown>,
): Runner {
  return new LocalDurableTestRunner({
    handlerFunction: withDurableExecution(
      async (_event: unknown, context: DurableContext) => {
        const seen = await see(() => operation(context));
        const firstRun = await context.step("record", async () => seen);
        await context.wait("replay", { seconds: 1 });
        return { firstRun, replay: seen };
      },
    ),
  }) as Runner;
}

async function bothViews(
  runner: Runner,
  drive: () => Promise<void> = async () => {},
): Promise<{ firstRun: Seen; replay: Seen }> {
  const executionPromise = runner.run({ payload: {} });
  await drive();
  const execution = await executionPromise;
  expect(execution.getStatus()).toBe("SUCCEEDED");
  const views = execution.getResult() as { firstRun: Seen; replay: Seen };
  // The class, type, and message are the same on the first run and on
  // replay. So code that branches on them stays deterministic.
  expect(views.replay).toEqual(views.firstRun);
  return views;
}

describe("MicroVM errors", () => {
  it("reports a rejected launch as MicrovmLaunchError", async () => {
    const client = new FakeMicrovmsClient();
    client.runResponses = [
      throwing(new ValidationException({ message: "bad image", ...metadata })),
    ];
    const runner = failingRunner((context) =>
      microvm(context, "build", {}, baseConfig(client)),
    );

    const { firstRun } = await bothViews(runner);

    expect(firstRun).toEqual({
      className: "MicrovmLaunchError",
      isMicrovmError: true,
      errorType: "MicrovmLaunchError",
      message: expect.stringMatching(
        /^MicroVM "build": the launch failed: .*bad image/,
      ),
    });
  });

  it("reports a route that rejects the job as MicrovmDeliveryError", async () => {
    const client = new FakeMicrovmsClient();
    const endpoint = new FakeEndpoint();
    endpoint.responses = [404];
    const runner = failingRunner((context) =>
      microvm(
        context,
        "build",
        {},
        {
          ...baseConfig(client),
          fetch: endpoint.fetch,
          request: { path: "/missing" },
        },
      ),
    );

    const { firstRun } = await bothViews(runner);

    expect(firstRun.className).toBe("MicrovmDeliveryError");
    expect(firstRun.errorType).toBe("MicrovmDeliveryError");
    expect(firstRun.message).toMatch(
      /^MicroVM "build": the job could not be delivered: .*HTTP 404/,
    );
    // The MicroVM was launched, so it is still terminated.
    expect(client.terminateInputs).toEqual([{ microvmIdentifier: "mvm-1" }]);
  });

  it("reports the job's failure as MicrovmJobFailedError with the job's type and data", async () => {
    const client = new FakeMicrovmsClient();
    const runner = failingRunner((context) =>
      microvm(context, "build", {}, baseConfig(client)),
    );

    const { firstRun } = await bothViews(runner, async () => {
      const callback = runner.getOperation("build.callback");
      await callback.waitForData(WaitingOperationStatus.STARTED);
      await callback.sendCallbackFailure({
        ErrorType: "BuildError",
        ErrorMessage: "3 tests failed",
        ErrorData: JSON.stringify({ failed: 3 }),
      });
    });

    expect(firstRun).toEqual({
      className: "MicrovmJobFailedError",
      isMicrovmError: true,
      errorType: "MicrovmJobFailedError",
      message: 'MicroVM "build": the job failed (BuildError): 3 tests failed',
      errorData: JSON.stringify({ failed: 3 }),
    });
  });

  it("reports a job without a result in time as MicrovmTimeoutError", async () => {
    const client = new FakeMicrovmsClient();
    const runner = failingRunner((context) =>
      microvm(
        context,
        "build",
        {},
        {
          ...baseConfig(client),
          timeout: { seconds: 2 },
        },
      ),
    );

    const { firstRun } = await bothViews(runner);

    expect(firstRun.className).toBe("MicrovmTimeoutError");
    expect(firstRun.errorType).toBe("MicrovmTimeoutError");
    expect(firstRun.message).toMatch(/^MicroVM "build": the job timed out: /);
  });

  it("reports a failed session job as MicrovmJobFailedError inside the handler and after it", async () => {
    const client = new FakeMicrovmsClient();
    const endpoint = new FakeEndpoint();
    let inHandler: Seen | undefined;
    const runner = failingRunner((context) =>
      microvmSession(
        context,
        "pipeline",
        { ...baseConfig(client), fetch: endpoint.fetch },
        async (vm, ctx) => {
          try {
            return await vm.invoke(
              ctx,
              "build",
              {},
              { timeout: { minutes: 5 } },
            );
          } catch (error) {
            inHandler = await see(() => Promise.reject(error));
            // The handler lets the failure leave the session.
            throw error;
          }
        },
      ),
    );
    const { firstRun } = await bothViews(runner, async () => {
      const callback = runner.getOperation("build.callback");
      await callback.waitForData(WaitingOperationStatus.STARTED);
      await callback.sendCallbackFailure({
        ErrorType: "BuildError",
        ErrorMessage: "compile error",
      });
    });

    expect(inHandler?.className).toBe("MicrovmJobFailedError");
    expect(firstRun.className).toBe("MicrovmJobFailedError");
    expect(firstRun.message).toBe(
      'MicroVM "build": the job failed (BuildError): compile error',
    );
  });

  it("keeps an error of the session handler's own code out of the MicroVM errors", async () => {
    const client = new FakeMicrovmsClient();
    const endpoint = new FakeEndpoint();
    const runner = failingRunner((context) =>
      microvmSession(
        context,
        "pipeline",
        { ...baseConfig(client), fetch: endpoint.fetch },
        async () => {
          throw new Error("handler gave up");
        },
      ),
    );

    const { firstRun } = await bothViews(runner);

    expect(firstRun.isMicrovmError).toBe(false);
    expect(firstRun.message).toContain("handler gave up");
  });

  it.each<[string, (context: DurableContext) => Promise<unknown>]>([
    [
      "a session",
      (context) =>
        microvmSession(
          context,
          "pipeline",
          {
            ...baseConfig(new FakeMicrovmsClient()),
            fetch: new FakeEndpoint().fetch,
          },
          async () => {
            throw new Error("handler gave up");
          },
        ),
    ],
    [
      "runInChildContext",
      (context) =>
        context.runInChildContext("pipeline", async () => {
          throw new Error("handler gave up");
        }),
    ],
  ])(
    "reports a plain Error from the handler of %s as ChildContextError, then StepError, then Error",
    async (_label, operation) => {
      // The chain of class names, outermost first.
      const chain = (error: unknown): string[] => {
        const names: string[] = [];
        for (let e = error as Error | undefined; e; e = e.cause as Error) {
          names.push(e instanceof Error ? e.constructor.name : typeof e);
        }
        return names;
      };
      const runner = new LocalDurableTestRunner({
        handlerFunction: withDurableExecution(
          async (_event: unknown, context: DurableContext) =>
            operation(context).catch((error: unknown) => chain(error)),
        ),
      });

      const execution = await runner.run({ payload: {} });

      expect(execution.getResult()).toEqual([
        "ChildContextError",
        "StepError",
        "Error",
      ]);
    },
  );

  it("keeps the StepError of a step that failed inside the session handler", async () => {
    const runner = new LocalDurableTestRunner({
      handlerFunction: withDurableExecution(
        async (_event: unknown, context: DurableContext) =>
          microvmSession(
            context,
            "pipeline",
            {
              ...baseConfig(new FakeMicrovmsClient()),
              fetch: new FakeEndpoint().fetch,
            },
            async (_vm, child) =>
              child.step(
                "check",
                async () => {
                  throw new Error("check failed");
                },
                { retryStrategy: () => ({ shouldRetry: false }) },
              ),
          ).catch((error: unknown) => (error as Error).constructor.name),
      ),
    });

    const execution = await runner.run({ payload: {} });

    expect(execution.getResult()).toBe("StepError");
  });

  it("reaches a caller outside another child context wrapped, with the MicroVM type in the cause chain", async () => {
    // The SDK wraps a failure that leaves a child context without an error
    // mapper in ChildContextError. It rebuilds the inner error type, which it
    // does not know, as StepError, and keeps the type as that error's
    // cause.name. So the class is restored only at the operation's own
    // boundary.
    const client = new FakeMicrovmsClient();
    client.runResponses = [
      throwing(new ValidationException({ message: "bad image", ...metadata })),
    ];
    const runner = new LocalDurableTestRunner({
      handlerFunction: withDurableExecution(
        async (_event: unknown, context: DurableContext) => {
          try {
            await context.runInChildContext("outer", (outer) =>
              microvm(outer, "build", {}, baseConfig(client)),
            );
          } catch (error) {
            const chain: string[] = [];
            let node: unknown = error;
            while (node instanceof Error) {
              chain.push(node.name);
              node = node.cause;
            }
            return { chain };
          }
          return "not failed";
        },
      ),
    });

    const execution = await runner.run({ payload: {} });

    expect(execution.getResult()).toEqual({
      chain: ["ChildContextError", "StepError", "MicrovmLaunchError"],
    });
  });

  it("passes through every SDK error type that fromErrorObject rebuilds as its own class", () => {
    // The list comes from the SDK's exports, not from this test. So the test
    // fails when fromErrorObject starts or stops rebuilding a type.
    const rebuiltTypes = Object.values(sdk)
      .filter(
        (value): value is typeof DurableOperationError =>
          typeof value === "function" &&
          value.prototype instanceof DurableOperationError,
      )
      .filter((ErrorClass) => {
        // A session handler runs in a child context, which keeps
        // BatchCompletionError as its own class.
        const rebuilt = DurableOperationError.fromErrorObject(
          {
            ErrorType: ErrorClass.name,
            ErrorMessage: "m",
          },
          { preserveBatchCompletionError: true },
        );
        return (
          rebuilt.constructor === ErrorClass &&
          rebuilt.errorType === ErrorClass.name
        );
      })
      .map((ErrorClass) => ErrorClass.name);

    expect([...SDK_ERROR_TYPES].sort()).toEqual(rebuiltTypes.sort());
    // A child context rebuilds BatchCompletionError as its own class. So the
    // session passes it through, like the other SDK error types.
    expect(rebuiltTypes).toContain("BatchCompletionError");
  });

  it("keeps the CallbackSubmitterError of a failed waitForCallback submitter in a session", async () => {
    const runner = new LocalDurableTestRunner({
      handlerFunction: withDurableExecution(
        async (_event: unknown, context: DurableContext) =>
          microvmSession(
            context,
            "pipeline",
            {
              ...baseConfig(new FakeMicrovmsClient()),
              fetch: new FakeEndpoint().fetch,
            },
            async (_vm, child) =>
              child.waitForCallback(
                "approval",
                async () => {
                  throw new Error("could not send the request");
                },
                { retryStrategy: () => ({ shouldRetry: false }) },
              ),
          ).catch((error: unknown) => (error as Error).constructor.name),
      ),
    });

    const execution = await runner.run({ payload: {} });

    expect(execution.getResult()).toBe("CallbackSubmitterError");
  });
  it("keeps the BatchCompletionError of a batch that a session handler failed", async () => {
    const runner = new LocalDurableTestRunner({
      handlerFunction: withDurableExecution(
        async (_event: unknown, context: DurableContext) =>
          microvmSession(
            context,
            "pipeline",
            {
              ...baseConfig(new FakeMicrovmsClient()),
              fetch: new FakeEndpoint().fetch,
            },
            async (_vm, child) => {
              const result = await child.map(
                "calls",
                [0, 1],
                async () => "ok",
                {
                  completionConfig: {
                    shouldComplete: ({ completedCount }) =>
                      completedCount >= 1
                        ? sdk.completeBatch(sdk.CompletionOutcome.FAILED)
                        : sdk.continueBatch(),
                  },
                },
              );
              result.throwIfError();
              return "not failed";
            },
          ).catch(
            (error: unknown) =>
              `${(error as Error).constructor.name} ${
                (error as sdk.BatchCompletionError).completionReason
              }`,
          ),
      ),
    });

    const execution = await runner.run({ payload: {} });

    expect(execution.getResult()).toBe(
      "BatchCompletionError CUSTOM_COMPLETION_FAILED",
    );
  });
});
