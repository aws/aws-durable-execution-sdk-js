import {
  vi,
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  type Mocked,
  type MockedFunction,
  type Mock,
} from "vitest";
import { withDurableExecution } from "./with-durable-execution";
import { initializeExecutionContext } from "./context/execution-context/execution-context";
import { createDurableContext } from "./context/durable-context/durable-context";
import { CheckpointManager } from "./utils/checkpoint/checkpoint-manager";
import { Console } from "node:console";
import { Context } from "aws-lambda";
import {
  DurableExecutionInvocationInput,
  DurableExecutionMode,
  InvocationStatus,
} from "./types";
import {
  DurableInstrumentationPlugin,
  DurableInstrumentationPluginFactory,
  DURABLE_INSTRUMENTATION_PLUGIN_REGISTRATION,
  PluginInvocationStatus,
} from "./types/plugin";
import { TEST_CONSTANTS } from "./testing/test-constants";
import { loadConfiguredPlugins } from "./utils/plugin/plugin-loader";
import { PluginLoadError } from "./errors/plugin-load-error/plugin-load-error";
import { TerminationReason } from "./termination-manager/types";
import { NonDeterministicExecutionError } from "./errors/non-deterministic-error/non-deterministic-error";

vi.mock("./context/execution-context/execution-context");
vi.mock("./context/durable-context/durable-context");
vi.mock("./utils/checkpoint/checkpoint-manager");
vi.mock("./utils/logger/logger", () => ({ log: vi.fn() }));
vi.mock("./utils/plugin/plugin-loader", () => ({
  loadConfiguredPlugins: vi.fn(),
}));

const mockEvent: DurableExecutionInvocationInput = {
  CheckpointToken: "token",
  DurableExecutionArn: "arn:test",
  InitialExecutionState: { Operations: [], NextMarker: "" },
};
const mockContext = {} as Context;
// Plugins are configured as factories: the SDK builds one instance per
// invocation. These tests are about what the hooks receive, not about instance
// lifetime, so each factory hands back the same instance every time.
const factoryFor = (
  plugin: DurableInstrumentationPlugin,
): DurableInstrumentationPluginFactory => ({ createPlugin: () => plugin });
// Flush the microtask queue without advancing fake timers, so we can observe
// whether a promise is still pending after all currently-scheduled
// microtasks have run.
const flushMicrotasks = async (): Promise<void> => {
  for (let i = 0; i < 50; i++) {
    await Promise.resolve();
  }
};
const mockTerminationManager = {
  getTerminationPromise: vi.fn(),
  terminate: vi.fn(),
  setCheckpointTerminatingCallback: vi.fn(),
  isTerminationRequested: vi.fn().mockReturnValue(false),
};
const mockExecutionContext = {
  _stepData: {
    "initial-op": {
      StartTimestamp: new Date("2024-06-01T12:00:00Z"),
      ExecutionDetails: {
        InputPayload: "{}",
      },
    },
  },
  durableExecutionArn: "arn:test",
  requestId: "req-123",
  terminationManager: mockTerminationManager,
  getRemainingTimeMs: (): number => Infinity,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  (
    loadConfiguredPlugins as MockedFunction<typeof loadConfiguredPlugins>
  ).mockImplementation(async (plugins) => [...(plugins ?? [])]);
  (initializeExecutionContext as Mock).mockResolvedValue({
    executionContext: mockExecutionContext,
    checkpointToken: TEST_CONSTANTS.CHECKPOINT_TOKEN,
    durableExecutionMode: DurableExecutionMode.ExecutionMode,
  });
  (createDurableContext as Mock).mockReturnValue({});
  // biome-ignore lint/complexity/useArrowFunction: invoked with `new`, so vitest needs a constructible implementation
  (CheckpointManager as unknown as Mock).mockImplementation(function () {
    return {
      checkpoint: vi.fn().mockResolvedValue(undefined),
      setTerminating: vi.fn(),
      isCheckpointTokenRevoked: vi.fn().mockReturnValue(false),
      checkpointExecutionResult: vi.fn().mockResolvedValue("sent"),
      dispose: vi.fn(),
      waitForQueueCompletion: vi.fn().mockResolvedValue(undefined),
    };
  });
  mockTerminationManager.getTerminationPromise.mockReturnValue(
    new Promise(() => {}),
  );
});

afterEach(() => vi.useRealTimers());

describe("plugin hooks", () => {
  let plugin: Mocked<DurableInstrumentationPlugin>;

  beforeEach(() => {
    plugin = {
      onInvocationStart: vi.fn(),
      onInvocationEnd: vi.fn(),
    };
  });

  it("forwards each runtime X-Ray header to invocation hooks on initial and resumed calls", async () => {
    const handler = withDurableExecution(vi.fn().mockResolvedValue({}), {
      plugins: [factoryFor(plugin)],
    });
    for (const mode of [
      DurableExecutionMode.ExecutionMode,
      DurableExecutionMode.ReplayMode,
    ]) {
      (initializeExecutionContext as Mock).mockResolvedValue({
        executionContext: mockExecutionContext,
        checkpointToken: TEST_CONSTANTS.CHECKPOINT_TOKEN,
        durableExecutionMode: mode,
      });
      const xRayTraceId = `Root=1-5759e988-bd862e3fe1be46a994272793;Parent=53995c3f42cd8ad8;Sampled=0`;
      await handler(mockEvent, { ...mockContext, xRayTraceId } as Context);
      expect(plugin.onInvocationStart).toHaveBeenLastCalledWith(
        expect.objectContaining({ xRayTraceId }),
      );
    }
  });

  it.each([undefined, null, ""])(
    "keeps an available runtime carrier authoritative when it returns %s",
    async (value) => {
      const handler = withDurableExecution(vi.fn().mockResolvedValue({}), {
        plugins: [factoryFor(plugin)],
      });
      const carrier = vi.fn(() => value);
      const runtimeContext = Object.assign(
        Object.create(
          Object.defineProperty({}, "xRayTraceId", { get: carrier }),
        ),
        mockContext,
      );
      await handler(mockEvent, runtimeContext);
      expect(plugin.onInvocationStart).toHaveBeenLastCalledWith(
        expect.objectContaining({ xRayTraceId: "" }),
      );
      expect(carrier).toHaveBeenCalledTimes(1);
    },
  );

  it("calls onInvocationStart with isFirstInvocation=true on first invocation", async () => {
    const handler = withDurableExecution(vi.fn().mockResolvedValue({}), {
      plugins: [factoryFor(plugin)],
    });
    await handler(mockEvent, mockContext);

    expect(
      vi.mocked(plugin.onInvocationStart!).mock.calls[0][0],
    ).not.toHaveProperty("xRayTraceId");
    expect(plugin.onInvocationStart).toHaveBeenCalledWith({
      requestId: "req-123",
      executionArn: "arn:test",
      isFirstInvocation: true,
      executionInput: expect.anything(),
      operations: expect.any(Object),
      updatedOperations: expect.any(Object),
      executionStartTimestamp: new Date("2024-06-01T12:00:00Z"),
    });
  });

  it("calls onInvocationStart without isFirstInvocation on replay invocations", async () => {
    (initializeExecutionContext as Mock).mockResolvedValue({
      executionContext: mockExecutionContext,
      checkpointToken: TEST_CONSTANTS.CHECKPOINT_TOKEN,
      durableExecutionMode: DurableExecutionMode.ReplayMode,
    });

    const handler = withDurableExecution(vi.fn().mockResolvedValue({}), {
      plugins: [factoryFor(plugin)],
    });
    await handler(mockEvent, mockContext);

    expect(plugin.onInvocationStart).toHaveBeenCalledWith({
      requestId: "req-123",
      executionArn: "arn:test",
      isFirstInvocation: false,
      executionInput: expect.anything(),
      operations: expect.any(Object),
      updatedOperations: expect.any(Object),
      executionStartTimestamp: new Date("2024-06-01T12:00:00Z"),
    });
  });

  it("calls onInvocationEnd with SUCCEEDED status on normal completion", async () => {
    const result = { ok: true };
    const handler = withDurableExecution(vi.fn().mockResolvedValue(result), {
      plugins: [factoryFor(plugin)],
    });
    await handler(mockEvent, mockContext);

    expect(plugin.onInvocationEnd).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: "req-123",
        executionArn: "arn:test",
        status: PluginInvocationStatus.SUCCEEDED,
        executionResult: result,
        executionError: undefined,
        executionInput: expect.anything(),
        operations: expect.any(Object),
      }),
    );
  });

  it("calls onInvocationEnd with FAILED status when handler throws", async () => {
    const error = new Error("handler error");
    const handler = withDurableExecution(vi.fn().mockRejectedValue(error), {
      plugins: [factoryFor(plugin)],
    });
    await handler(mockEvent, mockContext);

    expect(plugin.onInvocationEnd).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: "req-123",
        executionArn: "arn:test",
        status: PluginInvocationStatus.FAILED,
        executionError: error,
        executionResult: undefined,
        executionInput: expect.anything(),
        operations: expect.any(Object),
      }),
    );
  });

  it("calls onInvocationEnd exactly once per invocation even when handler throws", async () => {
    const handler = withDurableExecution(
      vi.fn().mockRejectedValue(new Error("boom")),
      { plugins: [factoryFor(plugin)] },
    );
    await handler(mockEvent, mockContext);

    expect(plugin.onInvocationEnd).toHaveBeenCalledTimes(1);
  });

  it("waits for an async onInvocationEnd to complete before the handler resolves", async () => {
    // Gate the hook so the test controls exactly when it finishes. If the SDK
    // awaits onInvocationEnd, the handler stays pending until we release the
    // gate. If it were fire-and-forget, the handler would resolve early.
    let releaseHook!: () => void;
    const hookGate = new Promise<void>((resolve) => {
      releaseHook = resolve;
    });
    let hookCompleted = false;
    const asyncPlugin: DurableInstrumentationPlugin = {
      onInvocationEnd: async () => {
        await hookGate;
        hookCompleted = true;
      },
    };

    const handler = withDurableExecution(
      vi.fn().mockResolvedValue({ ok: true }),
      { plugins: [factoryFor(asyncPlugin)] },
    );

    let handlerResolved = false;
    const handlerPromise = handler(mockEvent, mockContext).then((r) => {
      handlerResolved = true;
      return r;
    });

    // Flush all pending microtasks; the handler must remain blocked on the hook
    await flushMicrotasks();
    expect(hookCompleted).toBe(false);
    expect(handlerResolved).toBe(false);

    // Release the hook; only now may the handler resolve
    releaseHook();
    await handlerPromise;

    expect(hookCompleted).toBe(true);
    expect(handlerResolved).toBe(true);
  });

  it("waits for async onInvocationEnd even when the handler throws", async () => {
    let releaseHook!: () => void;
    const hookGate = new Promise<void>((resolve) => {
      releaseHook = resolve;
    });
    let hookCompleted = false;
    const asyncPlugin: DurableInstrumentationPlugin = {
      onInvocationEnd: async () => {
        await hookGate;
        hookCompleted = true;
      },
    };

    const handler = withDurableExecution(
      vi.fn().mockRejectedValue(new Error("handler error")),
      { plugins: [factoryFor(asyncPlugin)] },
    );

    let handlerResolved = false;
    const handlerPromise = handler(mockEvent, mockContext).then((r) => {
      handlerResolved = true;
      return r;
    });

    await flushMicrotasks();
    expect(hookCompleted).toBe(false);
    expect(handlerResolved).toBe(false);

    releaseHook();
    await handlerPromise;

    expect(hookCompleted).toBe(true);
    expect(handlerResolved).toBe(true);
  });

  it("fans out hooks to multiple plugins", async () => {
    const plugin2: Mocked<DurableInstrumentationPlugin> = {
      onInvocationStart: vi.fn(),
      onInvocationEnd: vi.fn(),
    };

    const handler = withDurableExecution(
      vi.fn().mockResolvedValue({ ok: true }),
      {
        plugins: [factoryFor(plugin), factoryFor(plugin2)],
      },
    );
    await handler(mockEvent, mockContext);

    expect(plugin.onInvocationStart).toHaveBeenCalled();
    expect(plugin2.onInvocationStart).toHaveBeenCalled();
    expect(plugin.onInvocationEnd).toHaveBeenCalledWith(
      expect.objectContaining({
        status: PluginInvocationStatus.SUCCEEDED,
        executionInput: expect.anything(),
        operations: expect.any(Object),
      }),
    );
    expect(plugin2.onInvocationEnd).toHaveBeenCalledWith(
      expect.objectContaining({
        status: PluginInvocationStatus.SUCCEEDED,
        executionInput: expect.anything(),
        operations: expect.any(Object),
      }),
    );
  });

  it("loads configured plugins once when the wrapped handler is initialized", async () => {
    const dynamicPlugin: Mocked<DurableInstrumentationPlugin> = {
      onInvocationStart: vi.fn(),
      onInvocationEnd: vi.fn(),
    };
    const explicitFactory = factoryFor(plugin);
    (
      loadConfiguredPlugins as MockedFunction<typeof loadConfiguredPlugins>
    ).mockResolvedValueOnce([explicitFactory, factoryFor(dynamicPlugin)]);

    const handler = withDurableExecution(vi.fn().mockResolvedValue({}), {
      plugins: [explicitFactory],
    });

    expect(loadConfiguredPlugins).toHaveBeenCalledTimes(1);
    expect(loadConfiguredPlugins).toHaveBeenCalledWith([explicitFactory]);

    await handler(mockEvent, mockContext);
    await handler(mockEvent, mockContext);

    // Loading — resolving and importing provider modules — still happens once
    // per wrapped handler. Only the instances are per invocation.
    expect(loadConfiguredPlugins).toHaveBeenCalledTimes(1);
    expect(plugin.onInvocationStart).toHaveBeenCalledTimes(2);
    expect(dynamicPlugin.onInvocationStart).toHaveBeenCalledTimes(2);
  });

  it("fails plugin loading errors before reading execution state", async () => {
    const pluginLoadError = new PluginLoadError(
      "invalid dynamic plugin configuration",
    );
    (
      loadConfiguredPlugins as MockedFunction<typeof loadConfiguredPlugins>
    ).mockRejectedValueOnce(pluginLoadError);

    const handler = withDurableExecution(vi.fn().mockResolvedValue({}));

    await expect(handler(mockEvent, mockContext)).resolves.toEqual({
      Status: InvocationStatus.FAILED,
      Error: expect.objectContaining({
        ErrorMessage: pluginLoadError.message,
        ErrorType: pluginLoadError.name,
      }),
    });
    expect(initializeExecutionContext).not.toHaveBeenCalled();
  });

  describe("plugin loading failure diagnostic", () => {
    const loadFailure = (reason: unknown): void => {
      (
        loadConfiguredPlugins as MockedFunction<typeof loadConfiguredPlugins>
      ).mockRejectedValue(reason);
    };
    // The default logger writes each record through Console.prototype.error.
    const parseLastRecord = (consoleError: Mock): Record<string, unknown> =>
      JSON.parse(consoleError.mock.lastCall?.[0] as string);

    it("logs an ERROR with the error, request id and execution ARN on every call", async () => {
      const consoleError = vi
        .spyOn(Console.prototype, "error")
        .mockImplementation(() => {});
      const pluginLoadError = new PluginLoadError(
        "Plugins 'A' and 'B' are mutually exclusive in group 'g'. Configure only one.",
      );
      loadFailure(pluginLoadError);
      const handler = withDurableExecution(vi.fn().mockResolvedValue({}));
      const context = { awsRequestId: "request-1" } as Context;

      await handler(mockEvent, context);
      await handler(mockEvent, context);

      expect(consoleError).toHaveBeenCalledTimes(2);
      expect(parseLastRecord(consoleError)).toEqual(
        expect.objectContaining({
          level: "ERROR",
          requestId: "request-1",
          executionArn: "arn:test",
          message: expect.stringContaining(
            "Plugin loading failed; failing the invocation.",
          ),
          errorMessage: pluginLoadError.message,
        }),
      );
      consoleError.mockRestore();
    });

    it("logs a rejection that is not an Error", async () => {
      const consoleError = vi
        .spyOn(Console.prototype, "error")
        .mockImplementation(() => {});
      loadFailure("import failed");
      const handler = withDurableExecution(vi.fn().mockResolvedValue({}));

      await handler(mockEvent, mockContext);

      expect(parseLastRecord(consoleError)).toEqual(
        expect.objectContaining({
          level: "ERROR",
          message: expect.stringContaining("import failed"),
        }),
      );
      consoleError.mockRestore();
    });

    it("keeps the FAILED result when writing the diagnostic throws", async () => {
      const consoleError = vi
        .spyOn(Console.prototype, "error")
        .mockImplementation(() => {
          throw new Error("log sink closed");
        });
      const pluginLoadError = new PluginLoadError("bad plugin configuration");
      loadFailure(pluginLoadError);
      const handler = withDurableExecution(vi.fn().mockResolvedValue({}));

      await expect(handler(mockEvent, mockContext)).resolves.toEqual({
        Status: InvocationStatus.FAILED,
        Error: expect.objectContaining({
          ErrorMessage: pluginLoadError.message,
          ErrorType: pluginLoadError.name,
        }),
      });
      consoleError.mockRestore();
    });
  });

  it("plugin errors do not affect SDK execution", async () => {
    const throwingPlugin: DurableInstrumentationPlugin = {
      onInvocationStart: () => {
        throw new Error("plugin bug");
      },
      wrapInvocation: () => {
        throw new Error("plugin bug");
      },
      onInvocationEnd: () => {
        throw new Error("plugin bug");
      },
    };

    const handler = withDurableExecution(
      vi.fn().mockResolvedValue({ ok: true }),
      { plugins: [factoryFor(throwingPlugin)] },
    );

    await expect(handler(mockEvent, mockContext)).resolves.toMatchObject({
      Status: "SUCCEEDED",
    });
  });

  it("enrichLogContext merges results from all plugins", async () => {
    const pluginA: DurableInstrumentationPlugin = {
      enrichLogContext: () => ({ traceId: "abc" }),
    };
    const pluginB: DurableInstrumentationPlugin = {
      enrichLogContext: () => ({ spanId: "xyz" }),
    };

    const { createPluginRunner } = await vi.importActual<
      typeof import("./utils/plugin/plugin-runner")
    >("./utils/plugin/plugin-runner");
    const runner = createPluginRunner([pluginA, pluginB]);

    expect(runner.enrichLogContext?.()).toEqual({
      traceId: "abc",
      spanId: "xyz",
    });
  });
});

describe("onInvocationEnd receives correct InvocationEndInfo on success", () => {
  it.each([
    { desc: "string result", returnValue: "hello world" },
    { desc: "number result", returnValue: 42 },
    { desc: "null result", returnValue: null },
    { desc: "boolean result", returnValue: true },
    { desc: "object result", returnValue: { foo: "bar", nested: { x: 1 } } },
    { desc: "array result", returnValue: [1, "two", { three: 3 }] },
    { desc: "empty object", returnValue: {} },
    { desc: "empty array", returnValue: [] },
    {
      desc: "deeply nested",
      returnValue: { a: { b: { c: { d: [1, 2, 3] } } } },
    },
    { desc: "special characters", returnValue: { msg: 'hello\n\t"world"' } },
  ])(
    "onInvocationEnd receives SUCCEEDED with $desc",
    async ({ returnValue }) => {
      const plugin: Mocked<DurableInstrumentationPlugin> = {
        onInvocationStart: vi.fn(),
        onInvocationEnd: vi.fn(),
      };

      const handler = withDurableExecution(
        vi.fn().mockResolvedValue(returnValue),
        { plugins: [factoryFor(plugin)] },
      );
      await handler(mockEvent, mockContext);

      expect(plugin.onInvocationEnd).toHaveBeenCalledTimes(1);
      const endInfo = (plugin.onInvocationEnd as Mock).mock.calls[0][0];

      expect(endInfo.status).toBe(PluginInvocationStatus.SUCCEEDED);
      expect(endInfo.executionResult).toEqual(returnValue);
      expect(endInfo.executionError).toBeUndefined();
    },
  );
});

describe("RETRYING never appears in Lambda response output", () => {
  const validStatuses = [
    InvocationStatus.SUCCEEDED,
    InvocationStatus.FAILED,
    InvocationStatus.PENDING,
  ];

  it.each([
    { desc: "string return", returnValue: "result" },
    { desc: "number return", returnValue: 123 },
    { desc: "null return", returnValue: null },
    { desc: "object return", returnValue: { ok: true } },
    { desc: "array return", returnValue: [1, 2, 3] },
    { desc: "boolean return", returnValue: false },
  ])(
    "output Status is never RETRYING for successful handler: $desc",
    async ({ returnValue }) => {
      const handler = withDurableExecution(
        vi.fn().mockResolvedValue(returnValue),
        { plugins: [] },
      );
      const output = await handler(mockEvent, mockContext);

      expect(validStatuses).toContain(output.Status);
      expect(output.Status).not.toBe("RETRYING");
    },
  );

  it.each([
    { desc: "simple error", errorMessage: "something went wrong" },
    { desc: "empty message", errorMessage: "" },
    { desc: "special characters", errorMessage: 'error: "unexpected" <token>' },
    { desc: "long message", errorMessage: "x".repeat(500) },
    { desc: "unicode message", errorMessage: "错误发生了 🚨" },
  ])(
    "output Status is never RETRYING for failing handler: $desc",
    async ({ errorMessage }) => {
      const handler = withDurableExecution(
        vi.fn().mockRejectedValue(new Error(errorMessage)),
        { plugins: [] },
      );
      const output = await handler(mockEvent, mockContext);

      expect(validStatuses).toContain(output.Status);
      expect(output.Status).not.toBe("RETRYING");
    },
  );
});

describe("onInvocationEnd receives correct InvocationEndInfo on failure", () => {
  it.each([
    { desc: "simple error", errorMessage: "handler failed" },
    { desc: "empty message", errorMessage: "" },
    { desc: "special characters", errorMessage: 'err: "oops" & <bad>' },
    { desc: "long message", errorMessage: "a".repeat(200) },
    { desc: "unicode message", errorMessage: "失敗しました 💥" },
    { desc: "multiline", errorMessage: "line1\nline2\nline3" },
  ])(
    "onInvocationEnd receives FAILED with correct error: $desc",
    async ({ errorMessage }) => {
      const plugin: Mocked<DurableInstrumentationPlugin> = {
        onInvocationStart: vi.fn(),
        onInvocationEnd: vi.fn(),
      };

      const thrownError = new Error(errorMessage);
      const handler = withDurableExecution(
        vi.fn().mockRejectedValue(thrownError),
        { plugins: [factoryFor(plugin)] },
      );
      await handler(mockEvent, mockContext);

      expect(plugin.onInvocationEnd).toHaveBeenCalledTimes(1);
      const endInfo = (plugin.onInvocationEnd as Mock).mock.calls[0][0];

      expect(endInfo.status).toBe(PluginInvocationStatus.FAILED);
      expect(endInfo.executionError).toBeInstanceOf(Error);
      expect(endInfo.executionError.message).toBe(errorMessage);
      expect(endInfo.executionResult).toBeUndefined();
    },
  );
});

describe("onInvocationEnd reflects the class of a termination", () => {
  // PluginInvocationStatus is public surface, so which status a termination reports is
  // part of the contract. A fault previously reached plugins as PENDING with no error,
  // because every reason without an explicit branch fell through to the suspend handling.
  const runWithTermination = async (
    reason: TerminationReason,
    details: { message: string; error?: Error },
  ): Promise<Record<string, unknown>> => {
    const plugin: Mocked<DurableInstrumentationPlugin> = {
      onInvocationStart: vi.fn(),
      onInvocationEnd: vi.fn(),
    };
    mockTerminationManager.getTerminationPromise.mockResolvedValue({
      reason,
      ...details,
    });

    const handler = withDurableExecution(
      vi.fn().mockReturnValue(new Promise(() => {})), // never resolves
      { plugins: [factoryFor(plugin)] },
    );
    await handler(mockEvent, mockContext);

    expect(plugin.onInvocationEnd).toHaveBeenCalledTimes(1);
    return (plugin.onInvocationEnd as Mock).mock.calls[0][0];
  };

  it("reports FAILED with the error for NON_DETERMINISM", async () => {
    const error = new NonDeterministicExecutionError(
      'Operation name mismatch for step "1"',
    );
    const endInfo = await runWithTermination(
      TerminationReason.NON_DETERMINISM,
      { message: error.message, error },
    );

    expect(endInfo.status).toBe(PluginInvocationStatus.FAILED);
    expect(endInfo.executionError).toBe(error);
    expect(endInfo.executionResult).toBeUndefined();
  });

  it("reports PENDING with no error for a suspend", async () => {
    const endInfo = await runWithTermination(TerminationReason.WAIT_SCHEDULED, {
      message: "Wait scheduled",
    });

    expect(endInfo.status).toBe(PluginInvocationStatus.PENDING);
    expect(endInfo.executionError).toBeUndefined();
    expect(endInfo.executionResult).toBeUndefined();
  });

  it("reports PENDING with the error when a suspend carries one", async () => {
    // A suspend reports no outcome to the service, so the error reaches plugins only. Where
    // the suspend has a cause, dropping it leaves nothing to diagnose from.
    const error = new Error("handler failed");
    const endInfo = await runWithTermination(
      TerminationReason.EXECUTION_SUSPENDED_BY_SERVICE,
      { message: "Checkpoint token withdrawn", error },
    );

    expect(endInfo.status).toBe(PluginInvocationStatus.PENDING);
    expect(endInfo.executionError).toBe(error);
    expect(endInfo.executionResult).toBeUndefined();
  });
});

describe("exclusive groups behind factory wrappers", () => {
  it("fails the invocation before any hook or the handler runs", async () => {
    const hook = vi.fn();
    const view = (name: string): DurableInstrumentationPluginFactory => ({
      createPlugin: () => ({
        onInvocationStart: hook,
        onInvocationEnd: hook,
        [DURABLE_INSTRUMENTATION_PLUGIN_REGISTRATION]: {
          name,
          exclusiveGroup: "view",
        },
      }),
    });
    const body = vi.fn().mockResolvedValue({});
    const handler = withDurableExecution(body, {
      plugins: [view("FirstView"), view("SecondView")],
    });

    const result = await handler(mockEvent, mockContext);

    expect(result).toEqual({
      Status: InvocationStatus.FAILED,
      Error: expect.objectContaining({
        ErrorType: "PluginLoadError",
        ErrorMessage: expect.stringContaining(
          "Plugins 'FirstView' and 'SecondView' are mutually exclusive",
        ),
      }),
    });
    expect(body).not.toHaveBeenCalled();
    expect(hook).not.toHaveBeenCalled();
  });
});
