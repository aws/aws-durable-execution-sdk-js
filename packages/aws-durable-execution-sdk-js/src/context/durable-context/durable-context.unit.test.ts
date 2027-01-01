import {
  vi,
  describe,
  it,
  expect,
  beforeEach,
  type MockedFunction,
  type Mock,
} from "vitest";
import { createDurableContext } from "./durable-context";
import { DurableExecutionMode, Duration, StepSemantics } from "../../types";
import { DurablePromise } from "../../types/durable-promise";
import { Context } from "aws-lambda";
import { OperationStatus, OperationType } from "../../types/wire";
import { createMockExecutionContext } from "../../testing/mock-context";
import { createDefaultLogger } from "../../utils/logger/default-logger";
import { DurableLogger } from "../../types/durable-logger";
import * as mod_step_handler from "../../handlers/step-handler/step-handler";
import * as mod_invoke_handler from "../../handlers/invoke-handler/invoke-handler";
import * as mod_run_in_child_context_handler from "../../handlers/run-in-child-context-handler/run-in-child-context-handler";
import * as mod_wait_handler from "../../handlers/wait-handler/wait-handler";
import * as mod_callback from "../../handlers/callback-handler/callback";
import * as mod_wait_for_callback_handler from "../../handlers/wait-for-callback-handler/wait-for-callback-handler";
import * as mod_wait_for_condition_handler from "../../handlers/wait-for-condition-handler/wait-for-condition-handler";
import * as mod_map_handler from "../../handlers/map-handler/map-handler";
import * as mod_parallel_handler from "../../handlers/parallel-handler/parallel-handler";
import * as mod_concurrent_execution_handler from "../../handlers/concurrent-execution-handler/concurrent-execution-handler";
import * as contextTracker from "../../utils/context-tracker/context-tracker";

vi.mock("../../utils/checkpoint/checkpoint-manager");
vi.mock("../../handlers/step-handler/step-handler");
vi.mock("../../handlers/invoke-handler/invoke-handler");
vi.mock(
  "../../handlers/run-in-child-context-handler/run-in-child-context-handler",
);
vi.mock("../../handlers/wait-handler/wait-handler");
vi.mock("../../handlers/callback-handler/callback");
vi.mock("../../handlers/wait-for-callback-handler/wait-for-callback-handler");
vi.mock("../../handlers/wait-for-condition-handler/wait-for-condition-handler");
vi.mock("../../handlers/map-handler/map-handler");
vi.mock("../../handlers/parallel-handler/parallel-handler");
vi.mock(
  "../../handlers/concurrent-execution-handler/concurrent-execution-handler",
);
vi.mock("../../utils/context-tracker/context-tracker");

describe("DurableContext", () => {
  let mockContext: Context;
  let mockLogger: DurableLogger;
  const mockDurableExecution = {
    checkpointManager: {
      checkpoint: vi.fn().mockResolvedValue(undefined),
      force: vi.fn().mockResolvedValue(undefined),
      setTerminating: vi.fn(),
      hasPendingAncestorCompletion: vi.fn().mockReturnValue(false),
      markOperationState: vi.fn(),
      markOperationAwaited: vi.fn(),
      waitForStatusChange: vi.fn().mockResolvedValue(undefined),
      waitForRetryTimer: vi.fn().mockResolvedValue(undefined),
      getOperationState: vi.fn(),
      getAllOperations: vi.fn().mockReturnValue([]),
    },
  } as any;

  beforeEach(() => {
    vi.clearAllMocks();

    // Setup default mock implementations
    const createStepHandler = mod_step_handler.createStepHandler as Mock;
    const createInvokeHandler = mod_invoke_handler.createInvokeHandler as Mock;
    const createRunInChildContextHandler =
      mod_run_in_child_context_handler.createRunInChildContextHandler as Mock;
    const createWaitHandler = mod_wait_handler.createWaitHandler as Mock;
    const createCallback = mod_callback.createCallback as Mock;
    const createWaitForCallbackHandler =
      mod_wait_for_callback_handler.createWaitForCallbackHandler as Mock;
    const createWaitForConditionHandler =
      mod_wait_for_condition_handler.createWaitForConditionHandler as Mock;
    const createMapHandler = mod_map_handler.createMapHandler as Mock;
    const createParallelHandler =
      mod_parallel_handler.createParallelHandler as Mock;
    const createConcurrentExecutionHandler =
      mod_concurrent_execution_handler.createConcurrentExecutionHandler as Mock;

    createStepHandler.mockReturnValue(vi.fn().mockResolvedValue(undefined));
    createInvokeHandler.mockReturnValue(vi.fn());
    createRunInChildContextHandler.mockReturnValue(vi.fn());
    createWaitHandler.mockReturnValue(
      () => new DurablePromise(() => Promise.resolve()),
    );
    createCallback.mockReturnValue(vi.fn());
    createWaitForCallbackHandler.mockReturnValue(vi.fn());
    createWaitForConditionHandler.mockReturnValue(
      () => new DurablePromise(() => Promise.resolve({})),
    );
    createMapHandler.mockReturnValue(vi.fn());
    createParallelHandler.mockReturnValue(vi.fn());
    createConcurrentExecutionHandler.mockReturnValue(vi.fn());

    mockContext = {
      awsRequestId: "test-request-id",
      functionName: "test-function",
      getRemainingTimeInMillis: (): number => 30000,
    } as Context;

    mockLogger = createDefaultLogger();
  });

  describe("createDurableContext", () => {
    it("should create context with all required methods", () => {
      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      expect(context.step).toBeDefined();
      expect(context.invoke).toBeDefined();
      expect(context.runInChildContext).toBeDefined();
      expect(context.wait).toBeDefined();
      expect(context.createCallback).toBeDefined();
      expect(context.waitForCallback).toBeDefined();
      expect(context.waitForCondition).toBeDefined();
      expect(context.map).toBeDefined();
      expect(context.parallel).toBeDefined();
      expect(context.promise).toBeDefined();
      expect(context.logger).toBeDefined();
      expect(context.configureLogger).toBeDefined();
    });

    it("should expose lambdaContext", () => {
      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      expect(context.lambdaContext).toBe(mockContext);
    });

    it("should expose Symbol.toStringTag for nominal type detection", () => {
      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      expect((context as any)[Symbol.toStringTag]).toBe("DurableContext");
      expect(Object.prototype.toString.call(context)).toBe(
        "[object DurableContext]",
      );
    });

    it("should expose a Symbol.for() brand for cross-library identity", () => {
      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      const brand = Symbol.for("@aws/durable-execution-sdk-js/durable-context");
      expect((context as any)[brand]).toBe(true);
    });
  });

  describe("defaultStepSemantics", () => {
    it("passes the execution's default step semantics to the step handler", async () => {
      const context = createDurableContext(
        createMockExecutionContext(),
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        {
          ...mockDurableExecution,
          defaultStepSemantics: StepSemantics.AtLeastOnceAsync,
        },
      );

      await context.step(async (): Promise<string> => "result");

      const createStepHandler = mod_step_handler.createStepHandler as Mock;
      expect(createStepHandler.mock.calls[0][10]).toBe(
        StepSemantics.AtLeastOnceAsync,
      );
    });
  });

  describe("defaultRetryStrategy", () => {
    it("passes the execution's default retry strategy to the step handler", async () => {
      const defaultRetryStrategy = () => ({ shouldRetry: false });
      const context = createDurableContext(
        createMockExecutionContext(),
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        {
          ...mockDurableExecution,
          defaultRetryStrategy,
        },
      );

      await context.step(async (): Promise<string> => "result");

      const createStepHandler = mod_step_handler.createStepHandler as Mock;
      expect(createStepHandler.mock.calls[0][11]).toBe(defaultRetryStrategy);
    });

    it("passes the default retry strategy to child contexts", async () => {
      const defaultRetryStrategy = () => ({ shouldRetry: false });
      const context = createDurableContext(
        createMockExecutionContext(),
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        {
          ...mockDurableExecution,
          defaultRetryStrategy,
        },
      );
      const runInChildContext =
        mod_run_in_child_context_handler.createRunInChildContextHandler as Mock;
      runInChildContext.mockReturnValue(vi.fn());

      await context.runInChildContext("child", async () => "result");

      const createChildContext = runInChildContext.mock.calls[0][5];
      const child = createChildContext(
        createMockExecutionContext(),
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
      );
      await child.step(async (): Promise<string> => "result");

      const createStepHandler = mod_step_handler.createStepHandler as Mock;
      expect(createStepHandler.mock.calls[0][11]).toBe(defaultRetryStrategy);
    });
  });

  describe("withModeManagement", () => {
    it("should execute operation in ExecutionMode", async () => {
      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      const createStepHandler = mod_step_handler.createStepHandler as Mock;
      const mockHandler = vi.fn().mockResolvedValue("result");
      createStepHandler.mockReturnValue(mockHandler);

      await context.step(async (): Promise<string> => "result");

      expect(mockHandler).toHaveBeenCalled();
    });

    it("should switch from ReplayMode to ExecutionMode when next step not found", async () => {
      const executionContext = createMockExecutionContext({
        getStepData: vi.fn().mockReturnValue(undefined),
      });

      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ReplayMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      await context.step(async (): Promise<string> => "result");

      expect(executionContext.getStepData).toHaveBeenCalled();
    });

    it("should stay in ReplayMode when the next op is a virtual context whose child is checkpointed", () => {
      // Virtual contexts are not checkpointed themselves, but their first child
      // is (under `${pendingStepId}-1`). Replay must not end prematurely (#578).
      const executionContext = createMockExecutionContext({
        getStepData: vi.fn((id: string) =>
          id === "1-1"
            ? ({ Id: "1-1", Status: OperationStatus.SUCCEEDED } as any)
            : undefined,
        ),
      });

      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ReplayMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      ) as any;

      context.checkAndUpdateReplayMode();

      expect(context.durableExecutionMode).toBe(
        DurableExecutionMode.ReplayMode,
      );
      expect(executionContext.getStepData).toHaveBeenCalledWith("1");
      expect(executionContext.getStepData).toHaveBeenCalledWith("1-1");
    });

    it("should switch to ExecutionMode when neither the next op nor its first child is checkpointed", () => {
      const executionContext = createMockExecutionContext({
        getStepData: vi.fn().mockReturnValue(undefined),
      });

      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ReplayMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      ) as any;

      context.checkAndUpdateReplayMode();

      expect(context.durableExecutionMode).toBe(
        DurableExecutionMode.ExecutionMode,
      );
    });

    it("should switch mode when step is unfinished", async () => {
      const executionContext = createMockExecutionContext({
        getStepData: vi
          .fn()
          .mockReturnValue({ Id: "1", Status: OperationStatus.STARTED }),
      });

      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ReplayMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      await context.step(async (): Promise<string> => "result");

      expect(executionContext.getStepData).toHaveBeenCalled();
    });

    it.each([
      [OperationStatus.TIMED_OUT, 1],
      [OperationStatus.STARTED, 0],
    ] as const)(
      "replays a callback only when finished (%s)",
      (status, calls) => {
        const executionContext = createMockExecutionContext({
          getStepData: vi.fn().mockReturnValue({
            Id: "1",
            Type: OperationType.CALLBACK,
            Status: status,
          }),
        });
        const context = createDurableContext(
          executionContext,
          mockContext,
          DurableExecutionMode.ReplaySucceededContext,
          mockLogger,
          undefined,
          mockDurableExecution,
        );

        void context.createCallback("approve");
        expect(mod_callback.createCallback).toHaveBeenCalledTimes(calls);
      },
    );

    it("should return non-resolving promise in ReplaySucceededContext for unfinished steps", () => {
      const executionContext = createMockExecutionContext({
        getStepData: vi
          .fn()
          .mockReturnValue({ Id: "1", Status: OperationStatus.STARTED }),
      });

      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ReplaySucceededContext,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      const promise = context.step(async (): Promise<string> => "result");
      expect(promise).toBeInstanceOf(DurablePromise);
    });
  });

  describe("step ID generation", () => {
    it("should generate sequential step IDs", async () => {
      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      await context.step(async (): Promise<void> => {});
      await context.step(async (): Promise<void> => {});

      const createStepHandler = mod_step_handler.createStepHandler as Mock;
      const createStepIdFn = createStepHandler.mock.calls[0][3];

      expect(createStepIdFn()).toBe("1");
      expect(createStepIdFn()).toBe("2");
      expect(createStepIdFn()).toBe("3");
    });

    it("should generate prefixed step IDs when prefix provided", async () => {
      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        "child",
        mockDurableExecution,
      );

      await context.step(async (): Promise<void> => {});

      const createStepHandler = mod_step_handler.createStepHandler as Mock;
      const createStepIdFn = createStepHandler.mock.calls[0][3];

      expect(createStepIdFn()).toBe("child-1");
      expect(createStepIdFn()).toBe("child-2");
    });
  });

  describe("operation handlers", () => {
    it("should call step handler", async () => {
      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      await context.step(async (): Promise<string> => "result");

      const createStepHandler = mod_step_handler.createStepHandler as Mock;
      expect(createStepHandler).toHaveBeenCalled();
    });

    it("should call invoke handler", async () => {
      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      await context.invoke("func", {});

      const createInvokeHandler =
        mod_invoke_handler.createInvokeHandler as Mock;
      expect(createInvokeHandler).toHaveBeenCalled();
    });

    it("should call runInChildContext handler", async () => {
      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      await context.runInChildContext(async (): Promise<string> => "result");

      const createRunInChildContextHandler =
        mod_run_in_child_context_handler.createRunInChildContextHandler as Mock;
      expect(createRunInChildContextHandler).toHaveBeenCalled();

      // Call the logger getter to cover line 222
      const getLoggerFn = createRunInChildContextHandler.mock.calls[0][4];
      const logger = getLoggerFn();
      expect(logger).toBeDefined();
    });

    it("should call wait handler", async () => {
      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      await context.wait({ seconds: 5 });

      const createWaitHandler = mod_wait_handler.createWaitHandler as Mock;
      expect(createWaitHandler).toHaveBeenCalled();
    });

    it("should call wait handler with name", async () => {
      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      const createWaitHandler = mod_wait_handler.createWaitHandler as Mock;
      const mockHandler = vi.fn(
        () => new DurablePromise(() => Promise.resolve()),
      );
      createWaitHandler.mockReturnValue(mockHandler);

      await context.wait("wait-name", { seconds: 5 });

      expect(mockHandler).toHaveBeenCalledWith("wait-name", { seconds: 5 });
    });

    it("should call createCallback handler", async () => {
      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      await context.createCallback();

      const createCallback = mod_callback.createCallback as Mock;
      expect(createCallback).toHaveBeenCalled();
    });

    it("should call waitForCallback handler", async () => {
      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      await context.waitForCallback(async (): Promise<void> => {});

      const createWaitForCallbackHandler =
        mod_wait_for_callback_handler.createWaitForCallbackHandler as Mock;
      expect(createWaitForCallbackHandler).toHaveBeenCalled();
    });

    it("should call waitForCondition handler", async () => {
      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      const checkFunc = vi.fn();
      const config = {
        initialState: {},
        waitStrategy: (): {
          shouldContinue: boolean;
          delay: Duration;
        } => ({
          shouldContinue: true,
          delay: { seconds: 1 },
        }),
      };

      await context.waitForCondition(checkFunc, config);

      const createWaitForConditionHandler =
        mod_wait_for_condition_handler.createWaitForConditionHandler as Mock;
      expect(createWaitForConditionHandler).toHaveBeenCalled();
    });

    it("should call waitForCondition handler with name", async () => {
      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      const createWaitForConditionHandler =
        mod_wait_for_condition_handler.createWaitForConditionHandler as Mock;
      const mockHandler = vi.fn();
      createWaitForConditionHandler.mockReturnValue(mockHandler);

      const checkFunc = vi.fn();
      const config = {
        initialState: {},
        waitStrategy: (): {
          shouldContinue: boolean;
          delay: Duration;
        } => ({
          shouldContinue: true,
          delay: { seconds: 1 },
        }),
      };

      await context.waitForCondition("condition-name", checkFunc, config);

      expect(mockHandler).toHaveBeenCalledWith(
        "condition-name",
        checkFunc,
        config,
      );
    });

    it("should track running operations via hasRunningOperations", async () => {
      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      const createInvokeHandler =
        mod_invoke_handler.createInvokeHandler as Mock;

      await context.invoke("func", {});

      // New invoke handler uses centralized termination, no hasRunningOperations parameter
      // Verify it was called with the new signature (context, checkpoint, createStepId, parentId, checkAndUpdateReplayMode, getDefaultSerdes, plugin)
      expect(createInvokeHandler.mock.calls[0].length).toBe(7);
    });

    it("should call map handler", async () => {
      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      await context.map([1, 2], async (): Promise<string> => "result");

      const createMapHandler = mod_map_handler.createMapHandler as Mock;
      expect(createMapHandler).toHaveBeenCalled();
    });

    it("should call parallel handler", async () => {
      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      await context.parallel([async (): Promise<string> => "result"]);

      const createParallelHandler =
        mod_parallel_handler.createParallelHandler as Mock;
      expect(createParallelHandler).toHaveBeenCalled();
    });
  });

  describe("custom logger", () => {
    it("should allow setting custom logger", () => {
      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      const customLogger = {
        log: vi.fn(),
        error: vi.fn(),
        warn: vi.fn(),
        info: vi.fn(),
        debug: vi.fn(),
        configureDurableLoggingContext: vi.fn(),
      };

      expect(() => context.configureLogger({ customLogger })).not.toThrow();
    });

    it("should reassign this.logger and use new custom logger after configureLogger", () => {
      const originalLogger = {
        log: vi.fn(),
        error: vi.fn(),
        warn: vi.fn(),
        info: vi.fn(),
        debug: vi.fn(),
      };

      const newCustomLogger = {
        log: vi.fn(),
        error: vi.fn(),
        warn: vi.fn(),
        info: vi.fn(),
        debug: vi.fn(),
        configureDurableLoggingContext: vi.fn(),
      };

      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        originalLogger,
        undefined,
        mockDurableExecution,
      );

      // Mock context to allow logging
      const mockGetActiveContext =
        contextTracker.getActiveContext as MockedFunction<
          typeof contextTracker.getActiveContext
        >;
      mockGetActiveContext.mockReturnValue(undefined);

      // Initially should use original logger
      context.logger.info("original message");
      expect(originalLogger.info).toHaveBeenCalledWith("original message");
      expect(newCustomLogger.info).not.toHaveBeenCalled();

      // Configure with new custom logger
      vi.clearAllMocks();
      context.configureLogger({ customLogger: newCustomLogger });

      // Now should use the new custom logger
      context.logger.info("new message");
      expect(newCustomLogger.info).toHaveBeenCalledWith("new message");
      expect(originalLogger.info).not.toHaveBeenCalled();

      // Verify configureDurableLoggingContext was called
      expect(
        newCustomLogger.configureDurableLoggingContext,
      ).toHaveBeenCalledWith({
        getDurableLogData: expect.any(Function),
        getLogEnrichment: expect.any(Function),
      });
    });

    it("should work with custom logger without configureDurableLoggingContext", () => {
      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      const customLoggerWithoutConfigure = {
        log: vi.fn(),
        error: vi.fn(),
        warn: vi.fn(),
        info: vi.fn(),
        debug: vi.fn(),
        // configureDurableLoggingContext is undefined/missing
      };

      expect(() =>
        context.configureLogger({ customLogger: customLoggerWithoutConfigure }),
      ).not.toThrow();
      expect(context.logger).toStrictEqual({
        log: expect.any(Function),
        info: expect.any(Function),
        warn: expect.any(Function),
        error: expect.any(Function),
        debug: expect.any(Function),
      });

      // Test that logger functions work and call underlying logger when modeAware is enabled (default)
      // Mock getActiveContext to return undefined (should allow logging)
      const mockGetActiveContext =
        contextTracker.getActiveContext as MockedFunction<
          typeof contextTracker.getActiveContext
        >;
      mockGetActiveContext.mockReturnValue(undefined);

      context.logger.info("test message");
      expect(customLoggerWithoutConfigure.info).toHaveBeenCalledWith(
        "test message",
      );
    });

    it("should call configureDurableLoggingContext when available during logger configuration", () => {
      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      const configureMock = vi.fn();
      const customLogger = {
        log: vi.fn(),
        error: vi.fn(),
        warn: vi.fn(),
        info: vi.fn(),
        debug: vi.fn(),
        configureDurableLoggingContext: configureMock,
      };

      context.configureLogger({ customLogger });

      expect(configureMock).toHaveBeenCalledWith({
        getDurableLogData: expect.any(Function),
        getLogEnrichment: expect.any(Function),
      });
    });
  });

  describe("configureDurableLoggingContext handling", () => {
    it("should create context with logger that has configureDurableLoggingContext", () => {
      const configureMock = vi.fn();
      const loggerWithConfigure = {
        log: vi.fn(),
        error: vi.fn(),
        warn: vi.fn(),
        info: vi.fn(),
        debug: vi.fn(),
        configureDurableLoggingContext: configureMock,
      };

      const executionContext = createMockExecutionContext();

      expect(() =>
        createDurableContext(
          executionContext,
          mockContext,
          DurableExecutionMode.ExecutionMode,
          loggerWithConfigure,
          undefined,
          mockDurableExecution,
        ),
      ).not.toThrow();

      expect(configureMock).toHaveBeenCalledWith({
        getDurableLogData: expect.any(Function),
        getLogEnrichment: expect.any(Function),
      });
    });

    it("should create context with logger without configureDurableLoggingContext", () => {
      const loggerWithoutConfigure = {
        log: vi.fn(),
        error: vi.fn(),
        warn: vi.fn(),
        info: vi.fn(),
        debug: vi.fn(),
        // configureDurableLoggingContext is undefined/missing
      };

      const executionContext = createMockExecutionContext();

      expect(() =>
        createDurableContext(
          executionContext,
          mockContext,
          DurableExecutionMode.ExecutionMode,
          loggerWithoutConfigure,
          undefined,
          mockDurableExecution,
        ),
      ).not.toThrow();

      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        loggerWithoutConfigure,
        undefined,
        mockDurableExecution,
      );

      expect(context.logger).toStrictEqual({
        log: expect.any(Function),
        info: expect.any(Function),
        warn: expect.any(Function),
        error: expect.any(Function),
        debug: expect.any(Function),
      });

      // Test that all context.logger functions call the underlying logger
      context.logger.info("test info");
      context.logger.warn("test warn");
      context.logger.error("test error");
      context.logger.debug("test debug");
      if (context.logger.log) {
        context.logger.log("INFO", "test log");
      }

      expect(loggerWithoutConfigure.info).toHaveBeenCalledWith("test info");
      expect(loggerWithoutConfigure.warn).toHaveBeenCalledWith("test warn");
      expect(loggerWithoutConfigure.error).toHaveBeenCalledWith("test error");
      expect(loggerWithoutConfigure.debug).toHaveBeenCalledWith("test debug");
      expect(loggerWithoutConfigure.log).toHaveBeenCalledWith(
        "INFO",
        "test log",
      );
    });

    it("should not call configureDurableLoggingContext when configuring logger with modeAware only", () => {
      const configureMock = vi.fn();
      const loggerWithConfigure = {
        log: vi.fn(),
        error: vi.fn(),
        warn: vi.fn(),
        info: vi.fn(),
        debug: vi.fn(),
        configureDurableLoggingContext: configureMock,
      };

      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        loggerWithConfigure,
        undefined,
        mockDurableExecution,
      );

      // Clear any calls from constructor
      configureMock.mockClear();

      // Only configure modeAware, not customLogger
      context.configureLogger({ modeAware: false });

      expect(configureMock).not.toHaveBeenCalled();
    });
  });

  describe("promise utilities", () => {
    it("should provide promise.all", () => {
      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      expect(context.promise.all).toBeDefined();
      expect(typeof context.promise.all).toBe("function");
    });

    it("should provide promise.allSettled", () => {
      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      expect(context.promise.allSettled).toBeDefined();
      expect(typeof context.promise.allSettled).toBe("function");
    });

    it("should provide promise.race", () => {
      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      expect(context.promise.race).toBeDefined();
      expect(typeof context.promise.race).toBe("function");
    });

    it("reads an old race checkpoint through the context's default serdes", async () => {
      const blockHandler = vi.fn().mockResolvedValue(0);
      (
        mod_run_in_child_context_handler.createRunInChildContextHandler as Mock
      ).mockReturnValue(blockHandler);
      const context = createDurableContext(
        createMockExecutionContext(),
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );
      context.configureSerdes({
        defaultSerdes: {
          serialize: async (value) => `enc:${JSON.stringify(value)}`,
          deserialize: async (data) =>
            data === undefined ? undefined : JSON.parse(data.slice(4)),
        },
      });

      context.promise.race([new DurablePromise(() => Promise.resolve(1))]);

      const { serdes } = blockHandler.mock.calls[0][2];
      await expect(
        serdes.deserialize('enc:"fast result"', {
          entityId: "id",
          durableExecutionArn: "arn",
        }),
      ).resolves.toBe("fast result");
    });

    it("should provide promise.any", () => {
      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      expect(context.promise.any).toBeDefined();
      expect(typeof context.promise.any).toBe("function");
    });
  });

  describe("mode-aware logging (shouldLog & createModeAwareLogger)", () => {
    let mockGetActiveContext: MockedFunction<
      typeof contextTracker.getActiveContext
    >;
    let mockLogger: DurableLogger;

    beforeEach(() => {
      mockGetActiveContext = contextTracker.getActiveContext as MockedFunction<
        typeof contextTracker.getActiveContext
      >;
      mockGetActiveContext.mockClear();

      mockLogger = {
        log: vi.fn(),
        error: vi.fn(),
        warn: vi.fn(),
        info: vi.fn(),
        debug: vi.fn(),
      };
    });

    it("should always log when modeAware is disabled", () => {
      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ReplayMode, // Even in replay mode
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      // Disable mode-aware logging
      context.configureLogger({ modeAware: false });

      // Mock active context in replay mode (normally would suppress logging)
      mockGetActiveContext.mockReturnValue({
        contextId: "step-1",
        durableExecutionMode: DurableExecutionMode.ReplayMode,
        attempt: 1,
      });

      // All logging should work regardless of mode
      context.logger.info("test message");
      context.logger.warn("test warning");
      context.logger.error("test error");
      context.logger.debug("test debug");
      context.logger.log!("INFO", "test log");

      expect(mockLogger.info).toHaveBeenCalledWith("test message");
      expect(mockLogger.warn).toHaveBeenCalledWith("test warning");
      expect(mockLogger.error).toHaveBeenCalledWith("test error");
      expect(mockLogger.debug).toHaveBeenCalledWith("test debug");
      expect(mockLogger.log).toHaveBeenCalledWith("INFO", "test log");
    });

    it.each([
      {
        scenario: "no active context",
        activeContext: undefined,
        contextMode: DurableExecutionMode.ExecutionMode,
        message: "no context",
      },
      {
        scenario: "root context with ExecutionMode",
        activeContext: {
          contextId: "root",
          durableExecutionMode: DurableExecutionMode.ReplayMode,
          attempt: 1,
        },
        contextMode: DurableExecutionMode.ExecutionMode,
        message: "root execution",
      },
      {
        scenario: "child context in ExecutionMode",
        activeContext: {
          contextId: "step-1",
          durableExecutionMode: DurableExecutionMode.ExecutionMode,
          attempt: 1,
        },
        contextMode: DurableExecutionMode.ExecutionMode,
        message: "child execution",
      },
    ])(
      "should log when $scenario",
      ({ activeContext, contextMode, message }) => {
        const executionContext = createMockExecutionContext();
        const context = createDurableContext(
          executionContext,
          mockContext,
          contextMode,
          mockLogger,
          undefined,
          mockDurableExecution,
        );

        mockGetActiveContext.mockReturnValue(activeContext);
        context.logger.info(message);

        expect(mockLogger.info).toHaveBeenCalledWith(message);
      },
    );

    it.each([
      {
        scenario: "root context in ReplayMode",
        activeContext: {
          contextId: "root",
          durableExecutionMode: DurableExecutionMode.ReplayMode,
          attempt: 1,
        },
        contextMode: DurableExecutionMode.ReplayMode,
        message: "root replay",
      },
      {
        scenario: "child context in ReplayMode",
        activeContext: {
          contextId: "step-1",
          durableExecutionMode: DurableExecutionMode.ReplayMode,
          attempt: 1,
        },
        contextMode: DurableExecutionMode.ReplayMode,
        message: "child replay",
      },
    ])(
      "should suppress logging when $scenario",
      ({ activeContext, contextMode, message }) => {
        const executionContext = createMockExecutionContext();
        const context = createDurableContext(
          executionContext,
          mockContext,
          contextMode,
          mockLogger,
          undefined,
          mockDurableExecution,
        );

        mockGetActiveContext.mockReturnValue(activeContext);
        context.logger.info(message);
        expect(mockLogger.info).not.toHaveBeenCalled();
      },
    );

    it("should create mode-aware logger with conditional log method based on underlying logger", () => {
      const mockLoggerWithLog = {
        log: vi.fn(),
        error: vi.fn(),
        warn: vi.fn(),
        info: vi.fn(),
        debug: vi.fn(),
      };

      const mockLoggerWithoutLog = {
        error: vi.fn(),
        warn: vi.fn(),
        info: vi.fn(),
        debug: vi.fn(),
        // no log method
      };

      const executionContext = createMockExecutionContext();

      // Test with log method present
      const contextWithLog = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLoggerWithLog,
        undefined,
        mockDurableExecution,
      );
      expect(contextWithLog.logger.log).toBeDefined();
      expect(typeof contextWithLog.logger.log).toBe("function");

      // Test without log method
      const contextWithoutLog = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ExecutionMode,
        mockLoggerWithoutLog,
        undefined,
        mockDurableExecution,
      );
      expect(contextWithoutLog.logger.log).toBeUndefined();

      // All contexts should have standard methods
      [contextWithLog, contextWithoutLog].forEach((context) => {
        expect(context.logger.info).toBeDefined();
        expect(context.logger.warn).toBeDefined();
        expect(context.logger.error).toBeDefined();
        expect(context.logger.debug).toBeDefined();
      });
    });

    it("should respect mode changes when reconfiguring logger", () => {
      const mockLogger = {
        log: vi.fn(),
        error: vi.fn(),
        warn: vi.fn(),
        info: vi.fn(),
        debug: vi.fn(),
      };

      const executionContext = createMockExecutionContext();
      const context = createDurableContext(
        executionContext,
        mockContext,
        DurableExecutionMode.ReplayMode,
        mockLogger,
        undefined,
        mockDurableExecution,
      );

      // Mock context that would normally suppress logging
      mockGetActiveContext.mockReturnValue({
        contextId: "step-1",
        durableExecutionMode: DurableExecutionMode.ReplayMode,
        attempt: 1,
      });

      // Initially, logging should be suppressed
      context.logger.info("suppressed message");
      expect(mockLogger.info).not.toHaveBeenCalled();

      // Disable mode-aware logging
      context.configureLogger({ modeAware: false });

      // Now logging should work
      context.logger.info("allowed message");
      expect(mockLogger.info).toHaveBeenCalledWith("allowed message");

      // Re-enable mode-aware logging
      vi.clearAllMocks();
      context.configureLogger({ modeAware: true });

      // Logging should be suppressed again
      context.logger.info("suppressed again");
      expect(mockLogger.info).not.toHaveBeenCalled();
    });
  });
});
