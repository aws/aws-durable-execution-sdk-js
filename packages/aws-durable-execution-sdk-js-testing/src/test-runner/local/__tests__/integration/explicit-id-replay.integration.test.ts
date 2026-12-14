import { createHash } from "crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type BatchResult,
  type ChildConfig,
  type Duration,
  type DurableContext,
  type DurableLogger,
  type DurablePromise,
  type InvocationInfo,
  type InvokeConfig,
  type MapConfig,
  type MapFunc,
  type StepConfig,
  type StepFunc,
  type WaitForConditionCheckFunc,
  type WaitForConditionConfig,
  withDurableExecution,
} from "@aws/durable-execution-sdk-js";
import { LocalDurableTestRunner } from "../../local-durable-test-runner";
import { WaitingOperationStatus } from "../../../types/durable-operation";

type ChildFunc<T, Logger extends DurableLogger> = (
  context: DurableContext<Logger>,
) => Promise<T>;

type ParallelFunc<T, Logger extends DurableLogger> = (
  context: DurableContext<Logger>,
) => Promise<T>;

interface NamedParallelBranch<T, Logger extends DurableLogger> {
  name?: string;
  func: ParallelFunc<T, Logger>;
}

interface ParallelConfig {
  maxConcurrency?: number | undefined;
}

type CreateCallbackResult<T> = [DurablePromise<T>, string];

interface InternalContext extends DurableContext {
  _stepWithExplicitId<T>(
    explicitId: string,
    nameOrFn: string | undefined | StepFunc<T, DurableLogger>,
    fnOrOptions?: StepFunc<T, DurableLogger> | StepConfig<T>,
    maybeOptions?: StepConfig<T>,
  ): DurablePromise<T>;
  _waitWithExplicitId(
    explicitId: string,
    nameOrDuration: string | Duration,
    maybeDuration?: Duration,
  ): DurablePromise<void>;
  _invokeWithExplicitId<I, O>(
    explicitId: string,
    nameOrFuncId: string,
    funcIdOrInput?: string | I,
    inputOrConfig?: I | InvokeConfig<I, O>,
    maybeConfig?: InvokeConfig<I, O>,
  ): DurablePromise<O>;
  _waitForConditionWithExplicitId<T>(
    explicitId: string,
    nameOrCheckFunc:
      | string
      | undefined
      | WaitForConditionCheckFunc<T, DurableLogger>,
    checkFuncOrConfig?:
      | WaitForConditionCheckFunc<T, DurableLogger>
      | WaitForConditionConfig<T>,
    maybeConfig?: WaitForConditionConfig<T>,
  ): DurablePromise<T>;
  _runInChildContextWithExplicitId<T>(
    explicitId: string,
    nameOrFn: string | undefined | ChildFunc<T, DurableLogger>,
    fnOrOptions?: ChildFunc<T, DurableLogger> | ChildConfig<T>,
    maybeOptions?: ChildConfig<T>,
  ): DurablePromise<T>;
  _mapWithExplicitId<TInput, TOutput>(
    explicitId: string,
    nameOrItems: string | undefined | TInput[],
    itemsOrMapFunc: TInput[] | MapFunc<TInput, TOutput, DurableLogger>,
    mapFuncOrConfig?:
      | MapFunc<TInput, TOutput, DurableLogger>
      | MapConfig<TInput, TOutput>,
    maybeConfig?: MapConfig<TInput, TOutput>,
  ): DurablePromise<BatchResult<TOutput>>;
  _parallelWithExplicitId<T>(
    explicitId: string,
    nameOrBranches:
      | string
      | undefined
      | (
          | ParallelFunc<T, DurableLogger>
          | NamedParallelBranch<T, DurableLogger>
        )[],
    branchesOrConfig?:
      | (
          | ParallelFunc<T, DurableLogger>
          | NamedParallelBranch<T, DurableLogger>
        )[]
      | ParallelConfig,
    maybeConfig?: ParallelConfig,
  ): DurablePromise<BatchResult<T>>;
  _createCallbackWithExplicitId<T>(
    explicitId: string,
    nameOrConfig?: string,
  ): DurablePromise<CreateCallbackResult<T>>;
  _waitForCallbackWithExplicitId<T>(
    explicitId: string,
    nameOrSubmitter?: string | ((...args: never[]) => Promise<void>),
    submitterOrConfig?: unknown,
    maybeConfig?: unknown,
  ): DurablePromise<T>;
}

function internal(context: DurableContext): InternalContext {
  return context as InternalContext;
}

function hashId(input: string): string {
  return createHash("md5").update(input).digest("hex").substring(0, 16);
}

type OperationKind =
  | "step"
  | "wait"
  | "invoke"
  | "waitForCondition"
  | "child"
  | "map"
  | "parallel"
  | "callback";

interface OperationHookEvent {
  invocation: number;
  hook: "start" | "end";
  name: string | undefined;
  type: string;
  subType: string | undefined;
  isReplay: boolean;
}

interface OperationHookRun {
  invocationCount: number;
  events: OperationHookEvent[];
}

async function runOperationWithHookRecording(
  kind: OperationKind,
  explicit: boolean,
): Promise<OperationHookRun> {
  const events: OperationHookEvent[] = [];
  let invocationCount = 0;
  let activeInvocation = 0;
  const handler = withDurableExecution(
    async (_event: unknown, context: DurableContext) => {
      activeInvocation = invocationCount++;
      const explicitContext = explicit ? internal(context) : undefined;
      switch (kind) {
        case "step": {
          // Fail the first attempt so the step is still STARTED when the invocation
          // ends. The retry attempt then replays the operation and emits its hook.
          const body: StepFunc<string, DurableLogger> = async (stepContext) => {
            if (stepContext.attempt === 1) {
              throw new Error("retry once to span an invocation");
            }
            return "step-result";
          };
          if (explicitContext) {
            await explicitContext._stepWithExplicitId("task-op", "op", body);
          } else {
            await context.step("op", body);
          }
          break;
        }
        case "wait":
          if (explicitContext) {
            await explicitContext._waitWithExplicitId("task-op", "op", {
              seconds: 1,
            });
          } else {
            await context.wait("op", { seconds: 1 });
          }
          break;
        case "invoke":
          if (explicitContext) {
            await explicitContext._invokeWithExplicitId("task-op", "op", "fn", {
              value: 1,
            });
          } else {
            await context.invoke("op", "fn", { value: 1 });
          }
          break;
        case "waitForCondition": {
          // Continue once so the condition is still STARTED when the invocation
          // ends. The next attempt replays the operation and emits its hook.
          const check: WaitForConditionCheckFunc<
            { attempts: number },
            DurableLogger
          > = async (state) => ({
            attempts: state.attempts + 1,
          });
          const config: WaitForConditionConfig<{ attempts: number }> = {
            initialState: { attempts: 0 },
            waitStrategy: (_state, attempt) =>
              attempt < 2
                ? { shouldContinue: true, delay: { seconds: 1 } }
                : { shouldContinue: false },
          };
          if (explicitContext) {
            await explicitContext._waitForConditionWithExplicitId(
              "task-op",
              "op",
              check,
              config,
            );
          } else {
            await context.waitForCondition("op", check, config);
          }
          break;
        }
        case "child": {
          const childFn: ChildFunc<number, DurableLogger> = async (child) => {
            // The wait keeps the child in flight past the first invocation.
            await child.wait("inner-wait", { seconds: 1 });
            return 1;
          };
          if (explicitContext) {
            await explicitContext._runInChildContextWithExplicitId(
              "task-op",
              "op",
              childFn,
            );
          } else {
            await context.runInChildContext("op", childFn);
          }
          break;
        }
        case "map": {
          const mapFn: MapFunc<number, number, DurableLogger> = async (
            child,
            item,
          ) => {
            // The wait keeps the map iteration in flight past the first invocation.
            await child.wait("item-wait", { seconds: 1 });
            return item;
          };
          if (explicitContext) {
            await explicitContext._mapWithExplicitId(
              "task-op",
              "op",
              [1],
              mapFn,
            );
          } else {
            await context.map("op", [1], mapFn);
          }
          break;
        }
        case "parallel": {
          const branches: ParallelFunc<number, DurableLogger>[] = [
            async (child) => {
              // The wait keeps the branch in flight past the first invocation.
              await child.wait("branch-wait", { seconds: 1 });
              return 1;
            },
          ];
          if (explicitContext) {
            await explicitContext._parallelWithExplicitId(
              "task-op",
              "op",
              branches,
            );
          } else {
            await context.parallel("op", branches);
          }
          break;
        }
        case "callback": {
          const [promise] = explicitContext
            ? await explicitContext._createCallbackWithExplicitId(
                "task-op",
                "op",
              )
            : await context.createCallback("op");
          await promise;
          break;
        }
      }
      await context.wait("pause", { seconds: 1 });
      return "done";
    },
    {
      plugins: [
        {
          createPlugin: () => ({
            onOperationStart: async (info) => {
              events.push({
                invocation: activeInvocation,
                hook: "start",
                name: info.name,
                type: info.type,
                subType: info.subType,
                isReplay: info.isReplay,
              });
            },
            onOperationEnd: async (info) => {
              events.push({
                invocation: activeInvocation,
                hook: "end",
                name: info.name,
                type: info.type,
                subType: info.subType,
                isReplay: info.isReplay,
              });
            },
          }),
        },
      ],
    },
  );
  const runner = new LocalDurableTestRunner({ handlerFunction: handler });
  if (kind === "invoke") {
    runner.registerDurableFunction(
      "fn",
      withDurableExecution(async () => "child-result"),
    );
  }
  const running = runner.run({ payload: {} });
  if (kind === "callback") {
    const callback = runner.getOperationById(
      hashId(explicit ? "task-op" : "1"),
    );
    await callback.waitForData(WaitingOperationStatus.STARTED);
    await callback.sendCallbackSuccess("callback-result");
  }
  const result = await running;
  expect(result.getStatus()).toBe("SUCCEEDED");
  return { invocationCount, events };
}

interface CallbackHookRun {
  invocationStarts: InvocationInfo[];
  events: OperationHookEvent[];
}

async function runWaitForCallbackWithHookRecording(
  explicit: boolean,
): Promise<CallbackHookRun> {
  const events: OperationHookEvent[] = [];
  const invocationStarts: InvocationInfo[] = [];
  let activeInvocation = 0;
  const handler = withDurableExecution(
    async (_event: unknown, context: DurableContext) => {
      activeInvocation++;
      if (explicit) {
        await internal(context)._waitForCallbackWithExplicitId(
          "task-callback",
          "task",
          async () => undefined,
        );
      } else {
        await context.waitForCallback("task", async () => undefined);
      }
      await context.wait("pause", { seconds: 1 });
      return "done";
    },
    {
      plugins: [
        {
          createPlugin: () => ({
            onInvocationStart: async (info) => {
              invocationStarts.push(info);
            },
            onOperationStart: async (info) => {
              events.push({
                invocation: activeInvocation,
                hook: "start",
                name: info.name,
                type: info.type,
                subType: info.subType,
                isReplay: info.isReplay,
              });
            },
            onOperationEnd: async (info) => {
              events.push({
                invocation: activeInvocation,
                hook: "end",
                name: info.name,
                type: info.type,
                subType: info.subType,
                isReplay: info.isReplay,
              });
            },
          }),
        },
      ],
    },
  );
  const runner = new LocalDurableTestRunner({ handlerFunction: handler });
  const running = runner.run({ payload: {} });
  const callback = runner.getOperationById(
    hashId(explicit ? "task-callback-1" : "1"),
  );
  await callback.waitForData(WaitingOperationStatus.SUBMITTED);
  await callback.sendCallbackSuccess("result");
  const result = await running;
  expect(result.getStatus()).toBe("SUCCEEDED");
  return { invocationStarts, events };
}

beforeAll(async () => {
  await LocalDurableTestRunner.setupTestEnvironment({ skipTime: true });
});

afterAll(async () => {
  await LocalDurableTestRunner.teardownTestEnvironment();
});

describe("explicit-ID replay state", () => {
  it("enters replay mode on the second invocation of an explicit-only context", async () => {
    const invocations: InvocationInfo[] = [];
    const info = vi.fn();
    const handler = withDurableExecution(
      async (_event: unknown, context: DurableContext) => {
        context.configureLogger({
          customLogger: {
            info,
            warn: vi.fn(),
            error: vi.fn(),
            debug: vi.fn(),
            log: vi.fn(),
          },
        });
        const step = await internal(context)._stepWithExplicitId(
          "task-step",
          "explicit",
          async () => "step-result",
        );
        await internal(context)._waitWithExplicitId("task-wait", "pause", {
          seconds: 1,
        });
        context.logger.info("after replay");
        return step;
      },
      {
        plugins: [
          {
            createPlugin: () => ({
              onInvocationStart: async (invocation) => {
                invocations.push(invocation);
              },
            }),
          },
        ],
      },
    );
    const runner = new LocalDurableTestRunner({ handlerFunction: handler });

    const result = await runner.run({ payload: {} });

    expect(result.getResult()).toBe("step-result");
    expect(invocations.length).toBeGreaterThanOrEqual(2);
    expect(invocations[0].isFirstInvocation).toBe(true);
    expect(invocations[1].isFirstInvocation).toBe(false);
    expect(info).not.toHaveBeenCalledWith("after replay");
  });
});

describe("explicit-ID operation replay hooks", () => {
  const kinds: OperationKind[] = [
    "step",
    "wait",
    "invoke",
    "waitForCondition",
    "child",
    "map",
    "parallel",
    "callback",
  ];

  for (const kind of kinds) {
    it(`matches native operation-hook isReplay values for ${kind} on a second invocation`, async () => {
      const native = await runOperationWithHookRecording(kind, false);
      const explicit = await runOperationWithHookRecording(kind, true);

      expect(native.invocationCount).toBeGreaterThanOrEqual(2);
      expect(explicit.invocationCount).toBeGreaterThanOrEqual(2);
      expect(explicit.events).toEqual(native.events);
      // The explicit operation must emit a replay hook, or the comparison above
      // cannot catch an explicit operation whose isReplay value is wrong.
      const replayEvents = (run: OperationHookRun) =>
        run.events.filter((event) => event.name === "op" && event.isReplay);
      expect(replayEvents(native)).not.toEqual([]);
      expect(replayEvents(explicit)).not.toEqual([]);
    });
  }
});

describe("explicit-ID callback replay hooks", () => {
  it("matches native waitForCallback isReplay values on a second invocation", async () => {
    const native = await runWaitForCallbackWithHookRecording(false);
    const explicit = await runWaitForCallbackWithHookRecording(true);

    expect(explicit.invocationStarts[0].isFirstInvocation).toBe(true);
    expect(explicit.invocationStarts.length).toBeGreaterThanOrEqual(2);

    const replayFlags = (run: CallbackHookRun) =>
      run.events
        .filter((event) => event.subType === "WaitForCallback")
        .map((event) => ({
          hook: event.hook,
          isReplay: event.isReplay,
        }));
    expect(replayFlags(explicit)).toEqual(replayFlags(native));
    expect(replayFlags(explicit)).toContainEqual({
      hook: "start",
      isReplay: true,
    });

    // The explicit outer Callback container is a separate operation from the
    // native inner WaitForCallback context. It must replay as well.
    const outerContainerReplayFlags = (run: CallbackHookRun) =>
      run.events
        .filter(
          (event) => event.type === "CONTEXT" && event.subType === "Callback",
        )
        .map((event) => ({
          hook: event.hook,
          isReplay: event.isReplay,
        }));
    expect(outerContainerReplayFlags(explicit)).toContainEqual({
      hook: "start",
      isReplay: true,
    });
  });
});

describe("explicit-ID callback failures", () => {
  async function runNativeFailure(kind: "failure" | "timeout") {
    const handler = withDurableExecution(
      async (_event: unknown, context: DurableContext) => {
        try {
          await context.waitForCallback("task", async () => undefined, {
            ...(kind === "timeout" && { timeout: { seconds: 1 } }),
          });
          return { name: "NO ERROR" };
        } catch (error) {
          const typed = error as Error;
          return {
            name: typed.constructor.name,
            errorType: (typed as Error & { errorType?: string }).errorType,
            isExternal:
              typed instanceof Error && typed.name === "CallbackExternalError",
            isTimeout:
              typed instanceof Error && typed.name === "CallbackTimeoutError",
          };
        }
      },
    );
    const runner = new LocalDurableTestRunner({ handlerFunction: handler });
    const running = runner.run({ payload: {} });
    if (kind === "failure") {
      const callback = runner.getOperationById(hashId("1"));
      await callback.waitForData(WaitingOperationStatus.SUBMITTED);
      await callback.sendCallbackFailure({
        ErrorMessage: "external failure",
        ErrorType: "ExternalFailure",
      });
    }
    const result = await running;
    return result.getResult();
  }

  async function runExplicitFailure(kind: "failure" | "timeout") {
    const handler = withDurableExecution(
      async (_event: unknown, context: DurableContext) => {
        try {
          await internal(context)._waitForCallbackWithExplicitId(
            "task-callback",
            "task",
            async () => undefined,
            {
              ...(kind === "timeout" && { timeout: { seconds: 1 } }),
            },
          );
          return { name: "NO ERROR" };
        } catch (error) {
          const typed = error as Error;
          return {
            name: typed.constructor.name,
            errorType: (typed as Error & { errorType?: string }).errorType,
            isExternal:
              typed instanceof Error && typed.name === "CallbackExternalError",
            isTimeout:
              typed instanceof Error && typed.name === "CallbackTimeoutError",
          };
        }
      },
    );
    const runner = new LocalDurableTestRunner({ handlerFunction: handler });
    const running = runner.run({ payload: {} });
    if (kind === "failure") {
      const callback = runner.getOperationById(hashId("task-callback-1"));
      await callback.waitForData(WaitingOperationStatus.SUBMITTED);
      await callback.sendCallbackFailure({
        ErrorMessage: "external failure",
        ErrorType: "ExternalFailure",
      });
    }
    const result = await running;
    return result.getResult();
  }

  it("matches the native error type for an externally failed callback", async () => {
    const native = await runNativeFailure("failure");
    const explicit = await runExplicitFailure("failure");

    expect(explicit).toEqual(native);
    expect(explicit).toMatchObject({
      name: "CallbackExternalError",
      errorType: "CallbackExternalError",
      isExternal: true,
    });
  });

  it("matches the native error type for a timed-out callback", async () => {
    const native = await runNativeFailure("timeout");
    const explicit = await runExplicitFailure("timeout");

    expect(explicit).toEqual(native);
    expect(explicit).toMatchObject({
      name: "CallbackTimeoutError",
      errorType: "CallbackTimeoutError",
      isTimeout: true,
    });
  });

  it("matches the native error type when the submitter fails", async () => {
    const run = async (explicitId: string | undefined) => {
      const handler = withDurableExecution(
        async (_event: unknown, context: DurableContext) => {
          const submitter = async () => {
            throw new Error("submitter failed");
          };
          const config = {
            retryStrategy: () => ({ shouldRetry: false }),
          } as const;
          try {
            if (explicitId === undefined) {
              await context.waitForCallback("task", submitter, config);
            } else {
              await internal(context)._waitForCallbackWithExplicitId(
                explicitId,
                "task",
                submitter,
                config,
              );
            }
            return { name: "NO ERROR" };
          } catch (error) {
            const typed = error as Error;
            return {
              name: typed.constructor.name,
              errorType: (typed as Error & { errorType?: string }).errorType,
            };
          }
        },
      );
      const runner = new LocalDurableTestRunner({ handlerFunction: handler });
      const result = await runner.run({ payload: {} });
      return result.getResult();
    };

    const native = await run(undefined);
    const explicit = await run("task-callback");

    expect(explicit).toEqual(native);
    expect(explicit).toMatchObject({
      name: "CallbackSubmitterError",
      errorType: "CallbackSubmitterError",
    });
  });
});
