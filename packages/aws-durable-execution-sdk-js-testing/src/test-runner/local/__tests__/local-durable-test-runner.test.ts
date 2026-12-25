import {
  vi,
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  type Mocked,
  type Mock,
} from "vitest";
import { LocalDurableTestRunner } from "../local-durable-test-runner";
import { OperationWithData } from "../../common/operations/operation-with-data";
import { TestExecutionOrchestrator } from "../test-execution-orchestrator";
import { ResultFormatter } from "../result-formatter";
import { LocalOperationStorage } from "../operations/local-operation-storage";
import { OperationWaitManager } from "../operations/operation-wait-manager";
import { InvocationStatus } from "@aws/durable-execution-sdk-js";
import { CheckpointWorkerManager } from "../worker/checkpoint-worker-manager";
import { FunctionStorage } from "../operations/function-storage";
import { IndexedOperations } from "../../common/indexed-operations";
import { CheckpointWorkerApiClient } from "../api-client/checkpoint-worker-api-client";
import { install } from "@sinonjs/fake-timers";

vi.mock("../test-execution-orchestrator");
vi.mock("../result-formatter");
vi.mock("../operations/local-operation-storage");
vi.mock("../operations/operation-wait-manager");
vi.mock("../operations/function-storage");
vi.mock("@sinonjs/fake-timers");

describe("LocalDurableTestRunner", () => {
  const mockHandlerFunction = vi.fn();
  let mockOrchestrator: Mocked<TestExecutionOrchestrator>;
  let mockResultFormatter: Mocked<ResultFormatter<{ success: boolean }>>;
  let mockOperationStorage: Partial<Mocked<LocalOperationStorage>>;
  let mockWaitManager: Partial<Mocked<OperationWaitManager>>;
  let mockCheckpointServerWorkerManager: Mocked<CheckpointWorkerManager>;
  let mockFunctionStorage: Mocked<FunctionStorage>;

  beforeEach(() => {
    vi.resetAllMocks();

    // Mock CheckpointServerWorkerManager first since it's used in constructor
    const checkpointServerUrl = "http://127.0.0.1:1234";
    mockCheckpointServerWorkerManager = {
      getServerInfo: vi.fn().mockReturnValue({
        url: checkpointServerUrl,
        port: 1234,
      }),
      setup: vi.fn().mockResolvedValue({
        url: checkpointServerUrl,
        port: 1234,
      }),
      teardown: vi.fn().mockResolvedValue(undefined),
    } as unknown as Mocked<CheckpointWorkerManager>;

    // Mock the getInstance method
    vi.spyOn(CheckpointWorkerManager, "getInstance").mockReturnValue(
      mockCheckpointServerWorkerManager,
    );

    // Create mock instances for dependency injection testing - now type-safe!
    mockWaitManager = {
      waitForOperation: vi.fn(),
      clearWaitingOperations: vi.fn(),
      handleCheckpointReceived: vi.fn(),
    };

    mockOperationStorage = {
      registerOperation: vi.fn(),
      populateOperations: vi.fn(),
      getHistoryEvents: vi.fn().mockReturnValue([]),
    };

    mockFunctionStorage = {
      registerFunction: vi.fn().mockReturnValue(mockFunctionStorage),
      registerDurableFunction: vi.fn().mockReturnValue(mockFunctionStorage),
      runHandler: vi.fn(),
    } as unknown as Mocked<FunctionStorage>;

    mockOrchestrator = {
      executeHandler: vi.fn().mockResolvedValue({
        Status: InvocationStatus.SUCCEEDED,
        Result: JSON.stringify({ success: true }),
      }),
      getInvocations: vi.fn().mockReturnValue([]),
    } as unknown as Mocked<TestExecutionOrchestrator>;

    mockResultFormatter = {
      formatTestResult: vi.fn().mockReturnValue({
        getOperations: vi.fn().mockReturnValue([]),
        getInvocations: vi.fn().mockReturnValue([]),
        getResult: vi.fn().mockReturnValue({ data: { success: true } }),
        getHistoryEvents: vi.fn(),
      }),
    } as unknown as Mocked<ResultFormatter<{ success: boolean }>>;

    // Mock constructors to return our mocks and verify proper dependency injection
    // biome-ignore lint/complexity/useArrowFunction: used with `new`, so it must be a constructible function
    (OperationWaitManager as Mock).mockImplementation(function () {
      return mockWaitManager;
    });
    // biome-ignore lint/complexity/useArrowFunction: used with `new`, so it must be a constructible function
    (LocalOperationStorage as Mock).mockImplementation(function () {
      return mockOperationStorage;
    });
    // biome-ignore lint/complexity/useArrowFunction: used with `new`, so it must be a constructible function
    (FunctionStorage as Mock).mockImplementation(function () {
      return mockFunctionStorage;
    });
    const orchestratorMock = TestExecutionOrchestrator as unknown as Mock;
    // biome-ignore lint/complexity/useArrowFunction: used with `new`, so it must be a constructible function
    orchestratorMock.mockImplementation(function () {
      return mockOrchestrator;
    });
    // biome-ignore lint/complexity/useArrowFunction: used with `new`, so it must be a constructible function
    (ResultFormatter as Mock).mockImplementation(function () {
      return mockResultFormatter;
    });
  });

  // biome-ignore lint/suspicious/noDuplicateTestHooks: GENUINE DEFECT, not stylistic -- two beforeEach hooks in one describe run in declaration order, which is easy to misread and to break by reordering. Should be merged; tracked as follow-up rather than changing test setup inside a toolchain migration.
  beforeEach(() => {
    delete process.env.DURABLE_LOCAL_RUNNER_REGION;
    delete process.env.DURABLE_LOCAL_RUNNER_ENDPOINT;
    delete process.env.DURABLE_LOCAL_RUNNER_CREDENTIALS;
  });

  afterEach(() => {
    delete process.env.DURABLE_LOCAL_RUNNER_REGION;
    delete process.env.DURABLE_LOCAL_RUNNER_ENDPOINT;
    delete process.env.DURABLE_LOCAL_RUNNER_CREDENTIALS;
    return LocalDurableTestRunner.teardownTestEnvironment();
  });

  describe("constructor", () => {
    it("should initialize with required dependencies", () => {
      const runner = new LocalDurableTestRunner<{ success: boolean }>({
        handlerFunction: mockHandlerFunction,
      });

      expect(runner).toBeDefined();
      expect(OperationWaitManager).toHaveBeenCalledWith(
        expect.any(IndexedOperations),
      );
      expect(LocalOperationStorage).toHaveBeenCalledWith(
        mockWaitManager,
        expect.any(Object),
        expect.any(Object),
        expect.any(Function),
      );
      expect(ResultFormatter).toHaveBeenCalled();
    });
  });

  describe("run", () => {
    it("should delegate to orchestrator and return formatted result", async () => {
      const runner = new LocalDurableTestRunner<{ success: boolean }>({
        handlerFunction: mockHandlerFunction,
      });

      const params = { payload: { input: "test" } };
      const result = await runner.run(params);

      expect(mockOrchestrator.executeHandler).toHaveBeenCalledWith(params);
      expect(mockResultFormatter.formatTestResult).toHaveBeenCalledWith(
        expect.objectContaining({
          Status: InvocationStatus.SUCCEEDED,
          Result: JSON.stringify({ success: true }),
        }),
        [],
        mockOperationStorage,
      );
      expect(result.getResult()).toEqual({ data: { success: true } });
    });

    it("should propagate execution errors", async () => {
      const runner = new LocalDurableTestRunner<{ success: boolean }>({
        handlerFunction: mockHandlerFunction,
      });

      const mockError = new Error("Execution failed");
      (mockOrchestrator.executeHandler as Mock).mockRejectedValue(mockError);

      await expect(runner.run()).rejects.toThrow("Execution failed");
    });

    it("should create TestExecutionOrchestrator with correct dependencies during run", async () => {
      await LocalDurableTestRunner.setupTestEnvironment();

      const runner = new LocalDurableTestRunner<{ success: boolean }>({
        handlerFunction: mockHandlerFunction,
      });

      await runner.run();

      // Verify TestExecutionOrchestrator was created with correct parameters
      expect(TestExecutionOrchestrator).toHaveBeenCalledWith(
        mockHandlerFunction,
        mockOperationStorage,
        expect.any(CheckpointWorkerApiClient),
        mockFunctionStorage,
        {
          enabled: false,
        }, // skipTime default
      );
    });

    it("should pass skipTime parameter to TestExecutionOrchestrator", async () => {
      await LocalDurableTestRunner.setupTestEnvironment({
        skipTime: true,
      });

      const runner = new LocalDurableTestRunner<{ success: boolean }>({
        handlerFunction: mockHandlerFunction,
      });

      await runner.run();

      expect(TestExecutionOrchestrator).toHaveBeenCalledWith(
        mockHandlerFunction,
        mockOperationStorage,
        expect.any(CheckpointWorkerApiClient), // CheckpointWorkerApiClient created with server URL
        mockFunctionStorage,
        {
          enabled: true,
        }, // skipTime
      );
    });

    it("should clear waiting operations even when execution fails", async () => {
      const runner = new LocalDurableTestRunner<{ success: boolean }>({
        handlerFunction: mockHandlerFunction,
      });

      const mockError = new Error("Execution failed");
      (mockOrchestrator.executeHandler as Mock).mockRejectedValue(mockError);

      await expect(runner.run()).rejects.toThrow("Execution failed");

      // Verify cleanup was still called
      expect(mockWaitManager.clearWaitingOperations).toHaveBeenCalled();
    });

    it("should sort history events from operation storage", async () => {
      const runner = new LocalDurableTestRunner<{ success: boolean }>({
        handlerFunction: mockHandlerFunction,
      });

      const mockHistoryEvents = [
        { EventId: 2 },
        { EventId: 1 },
        { EventId: 3 },
      ];
      (mockOperationStorage.getHistoryEvents as Mock).mockReturnValue(
        mockHistoryEvents,
      );

      await runner.run();

      expect(mockResultFormatter.formatTestResult).toHaveBeenCalledWith(
        expect.objectContaining({
          Status: InvocationStatus.SUCCEEDED,
          Result: JSON.stringify({ success: true }),
        }),
        [{ EventId: 1 }, { EventId: 2 }, { EventId: 3 }],
        mockOperationStorage,
      );
    });
  });

  describe("getOperation methods", () => {
    it("should create and register operation by name", () => {
      const runner = new LocalDurableTestRunner<{ success: boolean }>({
        handlerFunction: mockHandlerFunction,
      });

      const operation = runner.getOperation("testOp");

      expect(operation).toBeInstanceOf(OperationWithData);
      expect(mockOperationStorage.registerOperation).toHaveBeenCalledWith({
        operation,
        params: {
          name: "testOp",
        },
      });
    });

    it("should create and register operation by index", () => {
      const runner = new LocalDurableTestRunner<{ success: boolean }>({
        handlerFunction: mockHandlerFunction,
      });

      const operation = runner.getOperationByIndex(2);

      expect(operation).toBeInstanceOf(OperationWithData);
      expect(mockOperationStorage.registerOperation).toHaveBeenCalledWith({
        operation,
        params: {
          index: 2,
        },
      });
    });

    it("should create and register operation by name and index", () => {
      const runner = new LocalDurableTestRunner<{ success: boolean }>({
        handlerFunction: mockHandlerFunction,
      });

      const operation = runner.getOperationByNameAndIndex("testOp", 2);

      expect(operation).toBeInstanceOf(OperationWithData);
      expect(mockOperationStorage.registerOperation).toHaveBeenCalledWith({
        operation,
        params: {
          index: 2,
          name: "testOp",
        },
      });
    });

    it("should create and register operation by ID", () => {
      const runner = new LocalDurableTestRunner<{ success: boolean }>({
        handlerFunction: mockHandlerFunction,
      });

      const operation = runner.getOperationById("op-123");

      expect(operation).toBeInstanceOf(OperationWithData);
      expect(mockOperationStorage.registerOperation).toHaveBeenCalledWith({
        operation,
        params: {
          id: "op-123",
        },
      });
    });
  });

  describe("registerFunctions", () => {
    it("should register durable functions with function storage", () => {
      const runner = new LocalDurableTestRunner({
        handlerFunction: mockHandlerFunction,
      });

      const mockDurableHandler = vi.fn();

      runner.registerDurableFunction("durableFunction", mockDurableHandler);

      expect(mockFunctionStorage.registerDurableFunction).toHaveBeenCalledWith(
        "durableFunction",
        mockDurableHandler,
      );
    });

    it("should register functions with function storage", () => {
      const runner = new LocalDurableTestRunner({
        handlerFunction: mockHandlerFunction,
      });

      const mockHandler = vi.fn();

      runner.registerFunction("function", mockHandler);

      expect(mockFunctionStorage.registerFunction).toHaveBeenCalledWith(
        "function",
        mockHandler,
      );
    });

    it("should register durable and non-durable functions with function storage", () => {
      const runner = new LocalDurableTestRunner({
        handlerFunction: mockHandlerFunction,
      });

      const mockHandler = vi.fn();
      const mockDurableHandler = vi.fn();

      runner
        .registerFunction("function", mockHandler)
        .registerDurableFunction("durableFunction", mockDurableHandler);

      expect(mockFunctionStorage.registerFunction).toHaveBeenCalledWith(
        "function",
        mockHandler,
      );
      expect(mockFunctionStorage.registerDurableFunction).toHaveBeenCalledWith(
        "durableFunction",
        mockDurableHandler,
      );
    });
  });

  describe("static environment methods", () => {
    describe("setupTestEnvironment", () => {
      let mockFakeClock: { uninstall: Mock };

      beforeEach(() => {
        mockFakeClock = {
          uninstall: vi.fn(),
        };
        (install as Mock).mockReturnValue(mockFakeClock);
      });

      it("should pass undefined parameters to CheckpointWorkerManager", async () => {
        await LocalDurableTestRunner.setupTestEnvironment();

        expect(CheckpointWorkerManager.getInstance).toHaveBeenCalledWith({
          checkpointDelaySettings: undefined,
        });

        expect(mockCheckpointServerWorkerManager.setup).toHaveBeenCalled();
      });

      it("should pass parameters to CheckpointWorkerManager", async () => {
        await LocalDurableTestRunner.setupTestEnvironment({
          checkpointDelay: 100,
        });

        expect(CheckpointWorkerManager.getInstance).toHaveBeenCalledWith({
          checkpointDelaySettings: 100,
        });
        expect(mockCheckpointServerWorkerManager.setup).toHaveBeenCalled();
      });

      it("should not install fake timers if skip time is disabled", async () => {
        await LocalDurableTestRunner.setupTestEnvironment();

        expect(install).not.toHaveBeenCalled();
      });

      it("should install fake timers with correct configuration", async () => {
        vi.spyOn(Date, "now").mockReturnValue(1);

        await LocalDurableTestRunner.setupTestEnvironment({
          skipTime: true,
        });

        expect(install).toHaveBeenCalledWith({
          shouldAdvanceTime: true,
          shouldClearNativeTimers: true,
          toNotFake: ["setImmediate", "clearImmediate"],
          now: 1,
        });
      });

      it("should throw error if fake timers failed to be installed", async () => {
        const installError = new Error("Failed to install fake timers");
        (install as Mock).mockImplementation(() => {
          throw installError;
        });

        // Should throw an error
        await expect(
          LocalDurableTestRunner.setupTestEnvironment({
            skipTime: true,
          }),
        ).rejects.toThrow(installError);

        expect(install).toHaveBeenCalled();
      });

      it("should propagate setup errors", async () => {
        const setupError = new Error("Failed to start checkpoint server");
        mockCheckpointServerWorkerManager.setup.mockRejectedValue(setupError);

        await expect(
          LocalDurableTestRunner.setupTestEnvironment(),
        ).rejects.toThrow("Failed to start checkpoint server");

        expect(CheckpointWorkerManager.getInstance).toHaveBeenCalled();
        expect(mockCheckpointServerWorkerManager.setup).toHaveBeenCalled();
      });
    });

    describe("teardownTestEnvironment", () => {
      let mockFakeClock: { uninstall: Mock };

      beforeEach(() => {
        mockFakeClock = {
          uninstall: vi.fn(),
        };
        (install as Mock).mockReturnValue(mockFakeClock);
      });

      it("should delegate to CheckpointServerWorkerManager.getInstance().teardown()", async () => {
        mockCheckpointServerWorkerManager.teardown.mockResolvedValue(undefined);

        await LocalDurableTestRunner.setupTestEnvironment({ skipTime: true });
        await LocalDurableTestRunner.teardownTestEnvironment();

        expect(CheckpointWorkerManager.getInstance).toHaveBeenCalled();
        expect(mockCheckpointServerWorkerManager.teardown).toHaveBeenCalled();
        expect(mockFakeClock.uninstall).toHaveBeenCalled();
      });

      it("should propagate teardown errors", async () => {
        const teardownError = new Error("Failed to shutdown checkpoint server");
        mockCheckpointServerWorkerManager.teardown.mockRejectedValueOnce(
          teardownError,
        );

        await expect(
          LocalDurableTestRunner.teardownTestEnvironment(),
        ).rejects.toThrow("Failed to shutdown checkpoint server");

        expect(CheckpointWorkerManager.getInstance).toHaveBeenCalled();
        expect(mockCheckpointServerWorkerManager.teardown).toHaveBeenCalled();
      });
    });

    describe("environment lifecycle integration", () => {
      let mockFakeClock: { uninstall: Mock };

      beforeEach(() => {
        mockFakeClock = {
          uninstall: vi.fn(),
        };
        (install as Mock).mockReturnValue(mockFakeClock);
      });

      it("should allow setup and teardown to be called in sequence", async () => {
        mockCheckpointServerWorkerManager.setup.mockResolvedValue();
        mockCheckpointServerWorkerManager.teardown.mockResolvedValue(undefined);

        // Setup
        await LocalDurableTestRunner.setupTestEnvironment();

        // Teardown
        await LocalDurableTestRunner.teardownTestEnvironment();

        expect(mockCheckpointServerWorkerManager.setup).toHaveBeenCalledTimes(
          1,
        );
        expect(
          mockCheckpointServerWorkerManager.teardown,
        ).toHaveBeenCalledTimes(1);
      });

      it("should handle complete fake clock lifecycle with skipTime enabled", async () => {
        const mockNow = 1640995200000; // 2022-01-01T00:00:00.000Z
        vi.spyOn(Date, "now").mockReturnValue(mockNow);

        // Setup with skipTime enabled
        await LocalDurableTestRunner.setupTestEnvironment({ skipTime: true });

        // Verify fake clock was installed with correct config
        expect(install).toHaveBeenCalledWith({
          shouldAdvanceTime: true,
          shouldClearNativeTimers: true,
          toNotFake: ["setImmediate", "clearImmediate"],
          now: mockNow,
        });

        // Create and run a test instance
        const runner = new LocalDurableTestRunner<{ success: boolean }>({
          handlerFunction: mockHandlerFunction,
        });

        await runner.run();

        // Verify orchestrator was created with skipTime enabled and fakeClock
        expect(TestExecutionOrchestrator).toHaveBeenCalledWith(
          mockHandlerFunction,
          mockOperationStorage,
          expect.any(CheckpointWorkerApiClient),
          mockFunctionStorage,
          {
            enabled: true,
            fakeClock: mockFakeClock,
          },
        );

        // Teardown and verify fake clock cleanup
        await LocalDurableTestRunner.teardownTestEnvironment();

        expect(mockFakeClock.uninstall).toHaveBeenCalled();
      });
    });
  });
});
