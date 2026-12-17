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
  type Serdes,
  type SerdesConfig,
  type SerdesContext,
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

interface LifecycleEvent {
  invocation: number;
  hook: "operationStart" | "operationEnd" | "attemptStart" | "attemptEnd";
  name: string | undefined;
  type: string;
  subType: string | undefined;
  status: string | undefined;
  attempt: number | undefined;
  isReplay: boolean;
  error: string | undefined;
}

type CallbackOutcome =
  | { ok: true; value: unknown }
  | { ok: false; name: string; errorType: string | undefined; message: string };

interface SerdesRecorder {
  calls: string[];
  entityIds: string[];
}

interface CallbackScenario {
  resolve: "success" | "failure" | "timeout" | "none";
  payload?: string;
  serdesConfig?: (recorder: SerdesRecorder) => SerdesConfig;
  callbackConfig?: (recorder: SerdesRecorder) => Record<string, unknown>;
  submitter?: () => Promise<void>;
}

interface CallbackRun {
  status: string;
  /** Set when the runner rejects, as it does for an unrecoverable SerDes failure. */
  rejection: { name: string; message: string } | undefined;
  invocations: number;
  outcomes: CallbackOutcome[];
  events: LifecycleEvent[];
  serdes: SerdesRecorder;
  submitterCalls: number;
}

// The handler rebuilds its config on every invocation, so the decode count
// lives in the recorder.
function countCalls(recorder: SerdesRecorder, call: string): number {
  return recorder.calls.filter((entry) => entry === call).length;
}

function summarize(value: unknown): unknown {
  return typeof value === "string" && value.length > 1000
    ? {
        length: value.length,
        sha: createHash("sha256").update(value).digest("hex"),
      }
    : value;
}

/**
 * Runs one waitForCallback scenario through the native call or the explicit-ID
 * call. The handler records its outcome on every invocation that settles the
 * callback, and a trailing wait forces a replay invocation after the live one.
 */
async function runCallbackScenario(
  explicit: boolean,
  scenario: CallbackScenario,
): Promise<CallbackRun> {
  const events: LifecycleEvent[] = [];
  const outcomes: CallbackOutcome[] = [];
  const serdes: SerdesRecorder = { calls: [], entityIds: [] };
  let invocations = 0;
  let submitterCalls = 0;
  const record =
    (hook: LifecycleEvent["hook"]) =>
    async (info: {
      name?: string | undefined;
      type: string;
      subType?: string | undefined;
      status?: string | undefined;
      attempt?: number | undefined;
      isReplay: boolean;
      error?: Error | undefined;
    }): Promise<void> => {
      events.push({
        invocation: invocations,
        hook,
        name: info.name,
        type: info.type,
        subType: info.subType,
        status: info.status,
        attempt: info.attempt,
        isReplay: info.isReplay,
        error: info.error?.message,
      });
    };
  const handler = withDurableExecution(
    async (_event: unknown, context: DurableContext) => {
      invocations++;
      if (scenario.serdesConfig) {
        context.configureSerdes(scenario.serdesConfig(serdes));
      }
      const config = scenario.callbackConfig?.(serdes);
      const submitter = async (): Promise<void> => {
        submitterCalls++;
        await scenario.submitter?.();
      };
      try {
        const value = explicit
          ? await internal(context)._waitForCallbackWithExplicitId(
              "task-callback",
              "task",
              submitter,
              config,
            )
          : await context.waitForCallback("task", submitter, config as never);
        outcomes.push({ ok: true, value: summarize(value) });
      } catch (error) {
        const typed = error as Error & { errorType?: string };
        outcomes.push({
          ok: false,
          name: typed.constructor.name,
          errorType: typed.errorType,
          message: typed.message,
        });
      }
      await context.wait("pause", { seconds: 1 });
      return "done";
    },
    {
      plugins: [
        {
          createPlugin: () => ({
            onOperationStart: record("operationStart"),
            onOperationEnd: record("operationEnd"),
            onOperationAttemptStart: record("attemptStart"),
            onOperationAttemptEnd: record("attemptEnd"),
          }),
        },
      ],
    },
  );
  const runner = new LocalDurableTestRunner({ handlerFunction: handler });
  const running = runner.run({ payload: {} });
  if (scenario.resolve === "success" || scenario.resolve === "failure") {
    const callback = runner.getOperationById(
      hashId(explicit ? "task-callback" : "1"),
    );
    await callback.waitForData(WaitingOperationStatus.SUBMITTED);
    if (scenario.resolve === "success") {
      await callback.sendCallbackSuccess(scenario.payload ?? "result");
    } else {
      await callback.sendCallbackFailure({
        ErrorMessage: "external failure",
        ErrorType: "ExternalFailure",
      });
    }
  }
  let status = "REJECTED";
  let rejection: CallbackRun["rejection"];
  try {
    status = (await running).getStatus() ?? "UNKNOWN";
  } catch (error) {
    const typed = error as Error;
    rejection = { name: typed.constructor.name, message: typed.message };
  }
  return {
    status,
    rejection,
    invocations,
    outcomes,
    events,
    serdes,
    submitterCalls,
  };
}

/**
 * The explicit path runs under the ID "task-callback" where the native path
 * uses its counter ID "1" ("task-callback-2" and "1-2" for child IDs).
 * Normalizes only the ID fields so the runs can be compared. Names and error
 * messages stay raw, so an explicit ID replaced by a native-style ID fails the
 * comparison. The JSON round trip also drops undefined fields, so apply it to
 * both runs.
 */
function asNative(run: CallbackRun): CallbackRun {
  const normalized = JSON.parse(JSON.stringify(run)) as CallbackRun;
  normalized.serdes.entityIds = normalized.serdes.entityIds.map((id) =>
    id.replace(/^task-callback(?=-\d+$|$)/, "1"),
  );
  return normalized;
}

async function runBoth(scenario: CallbackScenario) {
  const native = await runCallbackScenario(false, scenario);
  const explicit = await runCallbackScenario(true, scenario);
  return {
    native: asNative(native),
    explicit,
    explicitAsNative: asNative(explicit),
  };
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

describe("explicit-ID callback parity with native waitForCallback", () => {
  const recordingSerdes = (
    label: string,
    recorder: SerdesRecorder,
  ): Serdes<unknown> => ({
    serialize: async (value, context) => {
      recorder.calls.push(`${label}.serialize`);
      recorder.entityIds.push(context.entityId);
      return JSON.stringify(value);
    },
    deserialize: async (data, context) => {
      recorder.calls.push(`${label}.deserialize`);
      recorder.entityIds.push(context.entityId);
      return data === undefined ? undefined : JSON.parse(data as string);
    },
  });

  it("matches lifecycle events on pending, resumed and replayed invocations", async () => {
    const { native, explicit, explicitAsNative } = await runBoth({
      resolve: "success",
    });

    expect(native.invocations).toBeGreaterThanOrEqual(3);
    expect(explicit.invocations).toBe(native.invocations);
    expect(explicitAsNative).toEqual(native);
    const subTypes = new Set(native.events.map((event) => event.subType));
    expect(subTypes).toContain("WaitForCallback");
    expect(subTypes).toContain("Callback");
    expect(subTypes).toContain("Step");
    // The first invocation is pending, the later ones resume and replay.
    expect(new Set(native.events.map((event) => event.invocation)).size).toBe(
      native.invocations,
    );
    expect(explicit.events.some((event) => event.isReplay)).toBe(true);
    expect(
      explicit.events.some(
        (event) => event.type === "CONTEXT" && event.subType === "Callback",
      ),
    ).toBe(false);
  });

  it("matches serdes calls, results and entity IDs with a rejecting handler default and a non-idempotent callback serdes", async () => {
    const rejectNonString = (recorder: SerdesRecorder): Serdes<unknown> => ({
      serialize: async (value) => {
        recorder.calls.push("default.serialize");
        if (value !== undefined && typeof value !== "string") {
          throw new Error("default serdes rejects a non-string value");
        }
        return JSON.stringify(value);
      },
      deserialize: async (data) => {
        recorder.calls.push("default.deserialize");
        if (data === undefined) {
          return undefined;
        }
        const value = JSON.parse(data as string);
        if (typeof value !== "string") {
          throw new Error("default serdes rejects a non-string value");
        }
        return value;
      },
    });
    const { native, explicit, explicitAsNative } = await runBoth({
      resolve: "success",
      serdesConfig: (recorder) => ({
        defaultSerdes: rejectNonString(recorder),
      }),
      callbackConfig: (recorder) => ({
        serdes: {
          deserialize: async (data: string, context: SerdesContext) => {
            recorder.calls.push("callback.deserialize");
            recorder.entityIds.push(context.entityId);
            return {
              decode: countCalls(recorder, "callback.deserialize"),
              data,
            };
          },
        },
      }),
    });

    expect(explicitAsNative).toEqual(native);
    expect(native.outcomes[0]).toEqual({
      ok: true,
      value: { decode: 1, data: "result" },
    });
    expect(native.serdes.calls).toContain("default.serialize");
    expect(
      native.serdes.calls.filter((call) => call === "callback.deserialize")
        .length,
    ).toBeGreaterThanOrEqual(1);
    // Native sees its counter ID, the explicit path sees the explicit ID.
    expect(native.serdes.entityIds).toContain("1");
    expect(explicit.serdes.entityIds).toContain("task-callback");
    expect(explicit.serdes.entityIds).not.toContain("1");
  });

  it("matches a result above 256 KiB that takes the ReplayChildren path", async () => {
    const payload = "x".repeat(300 * 1024);
    const { native, explicit, explicitAsNative } = await runBoth({
      resolve: "success",
      payload,
      serdesConfig: (recorder) => ({
        defaultSerdes: recordingSerdes("default", recorder),
      }),
    });

    expect(explicitAsNative).toEqual(native);
    expect(native.outcomes[0]).toMatchObject({
      ok: true,
      value: { length: payload.length },
    });
    expect(explicit.submitterCalls).toBe(1);
    // The raw IDs must be present before normalization, or the comparison
    // cannot catch an explicit path that used its native counter ID.
    expect(native.serdes.entityIds).toContain("1");
    expect(native.serdes.entityIds).toContain("1-2");
    expect(explicit.serdes.entityIds).toContain("task-callback");
    expect(explicit.serdes.entityIds).toContain("task-callback-2");
    expect(explicit.serdes.entityIds).not.toContain("1");
    expect(explicit.serdes.entityIds).not.toContain("1-2");
    // The child is not retained, so a later invocation re-runs it and replays
    // the callback and submitter operations inside it.
    const lastInvocation = native.invocations;
    expect(
      native.events.some(
        (event) =>
          event.invocation === lastInvocation && event.subType === "Callback",
      ),
    ).toBe(true);
  });

  it("matches a callback serdes that decodes live and fails on replay", async () => {
    const { native, explicit, explicitAsNative } = await runBoth({
      resolve: "success",
      callbackConfig: (recorder) => ({
        serdes: {
          deserialize: async (data: string, context: SerdesContext) => {
            recorder.calls.push("callback.deserialize");
            recorder.entityIds.push(context.entityId);
            if (countCalls(recorder, "callback.deserialize") > 1) {
              throw new Error("decode failed on replay");
            }
            return data;
          },
        },
      }),
    });

    // The only expected difference is the ID inside the error message. Compare
    // everything else as-is, and the message with the explicit ID mapped back.
    expect(explicitAsNative).toEqual({
      ...native,
      rejection: native.rejection && {
        ...native.rejection,
        message: native.rejection.message.replace("(1)", "(task-callback)"),
      },
    });
    // The live decode succeeds. The replay decode fails the whole invocation
    // before the handler can catch it, on both paths.
    expect(explicit.outcomes).toEqual([{ ok: true, value: "result" }]);
    expect(explicit.rejection).toMatchObject({ name: "SerdesFailedError" });
    expect(explicit.rejection?.message).toContain("decode failed on replay");
    // The message keeps the raw ID of the path that failed. Normalizing it
    // would hide an explicit path that reported the native counter ID.
    expect(native.rejection?.message).toContain("(1)");
    expect(native.rejection?.message).not.toContain("(task-callback)");
    expect(explicit.rejection?.message).toContain("(task-callback)");
    expect(explicit.rejection?.message).not.toContain("(1)");
    expect(explicit.serdes.entityIds).toContain("task-callback");
    expect(explicit.serdes.entityIds).not.toContain("1");
    expect(explicit.serdes.calls).toEqual([
      "callback.deserialize",
      "callback.deserialize",
    ]);
  });

  it("matches the error class and message of an externally failed callback, live and on replay", async () => {
    const { native, explicit, explicitAsNative } = await runBoth({
      resolve: "failure",
    });

    expect(explicitAsNative).toEqual(native);
    expect(explicit.outcomes).toHaveLength(2);
    for (const outcome of explicit.outcomes) {
      expect(outcome).toMatchObject({
        ok: false,
        name: "CallbackExternalError",
        errorType: "CallbackExternalError",
      });
    }
  });

  it("matches the error class and message of a timed-out callback, live and on replay", async () => {
    const { native, explicit, explicitAsNative } = await runBoth({
      resolve: "timeout",
      callbackConfig: () => ({ timeout: { seconds: 1 } }),
    });

    expect(explicitAsNative).toEqual(native);
    expect(explicit.outcomes).toHaveLength(2);
    for (const outcome of explicit.outcomes) {
      expect(outcome).toMatchObject({
        ok: false,
        name: "CallbackTimeoutError",
        errorType: "CallbackTimeoutError",
      });
    }
  });

  it("matches the error class and message of a failed submitter, live and on replay", async () => {
    const { native, explicit, explicitAsNative } = await runBoth({
      resolve: "none",
      callbackConfig: () => ({
        retryStrategy: () => ({ shouldRetry: false }),
      }),
      submitter: async () => {
        throw new Error("submitter failed");
      },
    });

    expect(explicitAsNative).toEqual(native);
    expect(explicit.outcomes).toHaveLength(2);
    for (const outcome of explicit.outcomes) {
      expect(outcome).toMatchObject({
        ok: false,
        name: "CallbackSubmitterError",
        errorType: "CallbackSubmitterError",
        message: expect.stringContaining("submitter failed"),
      });
    }
  });
});
