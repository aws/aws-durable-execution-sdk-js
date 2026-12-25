import { vi, describe, it, expect, type Mocked } from "vitest";
import {
  DurableInstrumentationPlugin,
  DurableInstrumentationPluginFactory,
  InvocationInfo,
} from "../../types/plugin";
import {
  DurableExecutionInvocationOutput,
  InvocationStatus,
} from "../../types/core";
import { createInvocationPluginRunner } from "./plugin-factory";

// The plugin diagnostics go through the SDK logger; tests capture its warn here.
const { loggerWarn } = vi.hoisted(() => ({ loggerWarn: vi.fn() }));
vi.mock("../logger/default-logger", () => ({
  createDefaultLogger: () => ({ warn: loggerWarn }),
}));

const succeededOutput: DurableExecutionInvocationOutput = {
  Status: InvocationStatus.SUCCEEDED,
  Result: "test-result",
};

const invocationInfo: InvocationInfo = {
  requestId: "req-1",
  executionArn: "arn:aws:lambda:us-east-1:123:function:fn:1/exec/abc",
  isFirstInvocation: true,
  executionInput: { test: true },
  operations: {},
  updatedOperations: {},
};

describe("createInvocationPluginRunner", () => {
  it("returns an empty runner when there are no factories", () => {
    expect(createInvocationPluginRunner([], invocationInfo)).toEqual({});
  });

  it("calls each factory's createPlugin exactly once per runner", () => {
    const createPlugin = vi.fn(() => ({}));

    createInvocationPluginRunner([{ createPlugin }], invocationInfo);

    expect(createPlugin).toHaveBeenCalledTimes(1);
  });

  it("hands the factory the invocation info the runner then dispatches", async () => {
    const seen: InvocationInfo[] = [];
    const factory: DurableInstrumentationPluginFactory = {
      createPlugin: (info) => {
        seen.push(info);
        return {
          onInvocationStart: async (startInfo) => {
            seen.push(startInfo);
          },
        };
      },
    };

    const runner = createInvocationPluginRunner([factory], invocationInfo);
    await runner.onInvocationStart?.(invocationInfo);

    // Same object, not an equal copy: a plugin may take its identity at
    // construction and compare it against what the first hook reports.
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe(invocationInfo);
    expect(seen[1]).toBe(invocationInfo);
  });

  it("creates one instance per runner and dispatches to that instance", async () => {
    const created: DurableInstrumentationPlugin[] = [];
    const factory: DurableInstrumentationPluginFactory = {
      createPlugin: () => {
        const plugin = { onInvocationStart: vi.fn() };
        created.push(plugin);
        return plugin;
      },
    };

    await createInvocationPluginRunner(
      [factory],
      invocationInfo,
    ).onInvocationStart?.(invocationInfo);
    await createInvocationPluginRunner(
      [factory],
      invocationInfo,
    ).onInvocationStart?.(invocationInfo);

    expect(created).toHaveLength(2);
    expect(created[0]).not.toBe(created[1]);
    expect(created[0].onInvocationStart).toHaveBeenCalledTimes(1);
    expect(created[1].onInvocationStart).toHaveBeenCalledTimes(1);
  });

  it("preserves factory order in the dispatched instances", async () => {
    const calls: string[] = [];
    const factory = (name: string): DurableInstrumentationPluginFactory => ({
      createPlugin: () => ({
        onInvocationStart: async () => {
          calls.push(name);
        },
      }),
    });

    await createInvocationPluginRunner(
      [factory("first"), factory("second")],
      invocationInfo,
    ).onInvocationStart?.(invocationInfo);

    expect(calls).toEqual(["first", "second"]);
  });

  it("keeps wrap hook nesting order across factory instances", async () => {
    const order: string[] = [];
    const wrapper = (
      name: string,
    ): DurableInstrumentationPlugin["wrapInvocation"] => {
      return async (_info, fn) => {
        order.push(`${name}-before`);
        const result = await fn();
        order.push(`${name}-after`);
        return result;
      };
    };

    const runner = createInvocationPluginRunner(
      [
        { createPlugin: () => ({ wrapInvocation: wrapper("outer") }) },
        { createPlugin: () => ({ wrapInvocation: wrapper("inner") }) },
      ],
      invocationInfo,
    );

    await expect(
      runner.wrapInvocation?.(invocationInfo, async () => {
        order.push("fn");
        return succeededOutput;
      }),
    ).resolves.toEqual(succeededOutput);
    expect(order).toEqual([
      "outer-before",
      "inner-before",
      "fn",
      "inner-after",
      "outer-after",
    ]);
  });

  it("contains a throwing factory and keeps the remaining plugins", async () => {
    const plugin: Mocked<DurableInstrumentationPlugin> = {
      onInvocationStart: vi.fn(),
    };
    const throwingFactory: DurableInstrumentationPluginFactory = {
      createPlugin: () => {
        throw new Error("factory bug");
      },
    };

    const runner = createInvocationPluginRunner(
      [throwingFactory, { createPlugin: () => plugin }],
      invocationInfo,
    );

    await expect(
      runner.onInvocationStart?.(invocationInfo),
    ).resolves.toBeUndefined();
    expect(plugin.onInvocationStart).toHaveBeenCalledWith(invocationInfo);
  });

  it("degrades to the no-plugin runner when the only factory throws", async () => {
    const runner = createInvocationPluginRunner(
      [
        {
          createPlugin: (): DurableInstrumentationPlugin => {
            throw new Error("factory bug");
          },
        },
      ],
      invocationInfo,
    );

    // Same shape as an empty plugin list, so the SDK's call site
    // (`wrapInvocation?.(...) ?? executeInvocation()`) still runs the invocation.
    expect(runner).toEqual({});
    const executeInvocation =
      async (): Promise<DurableExecutionInvocationOutput> => succeededOutput;
    await expect(
      runner.wrapInvocation?.(invocationInfo, executeInvocation) ??
        executeInvocation(),
    ).resolves.toEqual(succeededOutput);
  });

  it("contains a rejecting async factory and still runs the invocation", async () => {
    const warn = loggerWarn.mockClear().mockImplementation(() => {});
    try {
      // JavaScript providers are not constrained by the synchronous TS contract.
      const factory = {
        async createPlugin() {
          await Promise.resolve();
          throw new Error("async factory bug");
        },
      } as unknown as DurableInstrumentationPluginFactory;
      const start = vi.fn();
      const runner = createInvocationPluginRunner(
        [factory, { createPlugin: () => ({ onInvocationStart: start }) }],
        invocationInfo,
      );

      await runner.onInvocationStart?.(invocationInfo);
      const execute = vi.fn().mockResolvedValue(succeededOutput);
      await expect(
        runner.wrapInvocation?.(invocationInfo, execute) ?? execute(),
      ).resolves.toEqual(succeededOutput);
      // Give Node an unhandled-rejection turn; the SDK must observe the rejection.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(start).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("must return the plugin synchronously"),
        expect.objectContaining({ factory: expect.any(String) }),
      );
      expect(warn).toHaveBeenCalledWith(
        "Ignoring failure creating plugin.",
        expect.objectContaining({
          error: expect.stringContaining("async factory bug"),
        }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("skips fulfilled promises rather than treating them as plugin instances", async () => {
    const warn = loggerWarn.mockClear().mockImplementation(() => {});
    try {
      const start = vi.fn();
      const promise = Object.assign(
        Promise.resolve({ onInvocationStart: start }),
        { onInvocationStart: start },
      );
      const runner = createInvocationPluginRunner(
        [{ createPlugin: () => promise }],
        invocationInfo,
      );

      expect(runner).toEqual({});
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(start).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("must return the plugin synchronously"),
        expect.any(Object),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("observes a rejecting thenable without dispatching its hooks", async () => {
    const warn = loggerWarn.mockClear().mockImplementation(() => {});
    try {
      const start = vi.fn();
      const then = vi.fn(
        (_resolve: (value: unknown) => void, reject: (error: Error) => void) =>
          reject(new Error("thenable factory bug")),
      );
      const runner = createInvocationPluginRunner(
        [{ createPlugin: () => ({ then, onInvocationStart: start }) }],
        invocationInfo,
      );

      expect(runner).toEqual({});
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(then).toHaveBeenCalledTimes(1);
      expect(start).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        "Ignoring failure creating plugin.",
        expect.objectContaining({
          error: expect.stringContaining("thenable factory bug"),
        }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("contains a throwing then getter and keeps the remaining plugins", async () => {
    const invalidStart = vi.fn();
    const invalid = Object.defineProperty(
      { onInvocationStart: invalidStart },
      // biome-ignore lint/suspicious/noThenProperty: This malformed thenable intentionally exercises the isolation boundary.
      "then",
      {
        get: () => {
          throw new Error("then getter bug");
        },
      },
    );
    const start = vi.fn();
    const runner = createInvocationPluginRunner(
      [
        { createPlugin: () => invalid },
        { createPlugin: () => ({ onInvocationStart: start }) },
      ],
      invocationInfo,
    );

    await runner.onInvocationStart?.(invocationInfo);
    expect(invalidStart).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("recovers on the next invocation after a factory throws once", async () => {
    const plugin: Mocked<DurableInstrumentationPlugin> = {
      onInvocationStart: vi.fn(),
    };
    let attempt = 0;
    const factory: DurableInstrumentationPluginFactory = {
      createPlugin: () => {
        attempt += 1;
        if (attempt === 1) throw new Error("cold start hiccup");
        return plugin;
      },
    };

    await createInvocationPluginRunner(
      [factory],
      invocationInfo,
    ).onInvocationStart?.(invocationInfo);
    expect(plugin.onInvocationStart).not.toHaveBeenCalled();

    await createInvocationPluginRunner(
      [factory],
      invocationInfo,
    ).onInvocationStart?.(invocationInfo);
    expect(plugin.onInvocationStart).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, null])(
    "skips a factory that returns %p",
    async (value) => {
      const plugin: Mocked<DurableInstrumentationPlugin> = {
        onInvocationStart: vi.fn(),
      };
      const factory: DurableInstrumentationPluginFactory = {
        createPlugin: () => value,
      };

      const runner = createInvocationPluginRunner(
        [factory, { createPlugin: () => plugin }],
        invocationInfo,
      );

      await expect(
        runner.onInvocationStart?.(invocationInfo),
      ).resolves.toBeUndefined();
      expect(plugin.onInvocationStart).toHaveBeenCalledTimes(1);
    },
  );

  it("can skip one invocation and create a typed plugin for the next", async () => {
    const calls: string[] = [];
    const factory: DurableInstrumentationPluginFactory<{
      onInvocationStart(info: InvocationInfo): Promise<void>;
    }> = {
      createPlugin(info) {
        if (info.isFirstInvocation) return null;
        return {
          async onInvocationStart(startInfo) {
            calls.push(startInfo.requestId);
          },
        };
      },
    };
    const resumedInfo = {
      ...invocationInfo,
      requestId: "req-resumed",
      isFirstInvocation: false,
    };

    expect(createInvocationPluginRunner([factory], invocationInfo)).toEqual({});
    await createInvocationPluginRunner(
      [factory],
      resumedInfo,
    ).onInvocationStart?.(resumedInfo);
    expect(calls).toEqual(["req-resumed"]);
  });

  it("merges enrichLogContext across factory plugins", () => {
    const runner = createInvocationPluginRunner(
      [
        {
          createPlugin: () => ({
            enrichLogContext: () => ({ traceId: "abc" }),
          }),
        },
        {
          createPlugin: () => ({ enrichLogContext: () => ({ spanId: "xyz" }) }),
        },
      ],
      invocationInfo,
    );

    expect(runner.enrichLogContext?.()).toEqual({
      traceId: "abc",
      spanId: "xyz",
    });
  });
});

describe.each(["sync-hook", "async-hook", "factory"] as const)(
  "failure diagnostic: %s",
  (mode) => {
    it.each(["x", new Error("x"), null, undefined])(
      "warns and keeps running healthy plugins: %p",
      async (reason) => {
        const warn = loggerWarn.mockClear().mockImplementation(() => {});
        const healthyStart = vi.fn().mockResolvedValue(undefined);

        class FailingPlugin {
          onInvocationStart(): Promise<void> {
            if (mode === "async-hook") return Promise.reject(reason);
            throw reason;
          }
        }
        class FailingFactory {
          createPlugin(): FailingPlugin {
            if (mode === "factory") throw reason;
            return new FailingPlugin();
          }
        }

        try {
          const runner = createInvocationPluginRunner(
            [
              new FailingFactory(),
              { createPlugin: () => ({ onInvocationStart: healthyStart }) },
            ],
            invocationInfo,
          );
          await expect(
            runner.onInvocationStart!(invocationInfo),
          ).resolves.toBeUndefined();

          expect(healthyStart).toHaveBeenCalledTimes(1);
          expect(warn).toHaveBeenCalledTimes(1);
          expect(warn).toHaveBeenCalledWith(
            expect.any(String),
            expect.objectContaining({
              error: expect.stringContaining(String(reason)),
              ...(mode === "factory"
                ? { factory: "FailingFactory (factories[0])" }
                : {
                    plugin: "FailingPlugin (plugins[0])",
                    hook: "onInvocationStart",
                  }),
            }),
          );
        } finally {
          warn.mockRestore();
        }
      },
    );
  },
);

describe("failure diagnostic: other cases", () => {
  it("warns for an operation hook that rejects", async () => {
    const warn = loggerWarn.mockClear().mockImplementation(() => {});
    try {
      const runner = createInvocationPluginRunner(
        [
          {
            createPlugin: () => ({
              onOperationStart: () => Promise.reject("x"),
            }),
          },
        ],
        invocationInfo,
      );
      await runner.onOperationStart!({} as never);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ hook: "onOperationStart", error: "x" }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("logs the stack of a thrown Error so the line that threw is visible", () => {
    const warn = loggerWarn.mockClear().mockImplementation(() => {});
    try {
      createInvocationPluginRunner(
        [
          {
            createPlugin: () => {
              throw new Error("stack check");
            },
          },
        ],
        invocationInfo,
      );

      expect(warn).toHaveBeenCalledWith(
        "Ignoring failure creating plugin.",
        expect.objectContaining({
          error: expect.stringMatching(/stack check\n\s+at /),
        }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("describes a thrown value that cannot be converted to a string", async () => {
    const warn = loggerWarn.mockClear().mockImplementation(() => {});
    try {
      const runner = createInvocationPluginRunner(
        [
          {
            createPlugin: () => {
              throw Object.create(null);
            },
          },
        ],
        invocationInfo,
      );

      expect(runner).toEqual({});
      expect(warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ error: "unprintable value" }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("does not let a failing SDK logger change the outcome", async () => {
    const warn = loggerWarn.mockClear().mockImplementation(() => {
      throw new Error("logger broken");
    });
    try {
      const runner = createInvocationPluginRunner(
        [
          {
            createPlugin: () => ({
              onInvocationStart: () => Promise.reject(new Error("x")),
            }),
          },
        ],
        invocationInfo,
      );

      await expect(
        runner.onInvocationStart!(invocationInfo),
      ).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps a non-object createPlugin result from failing admission", () => {
    // An untyped provider can return anything; only objects declare a group.
    expect(() =>
      createInvocationPluginRunner(
        [{ createPlugin: () => 1 as unknown as DurableInstrumentationPlugin }],
        invocationInfo,
      ),
    ).not.toThrow();
  });
});
