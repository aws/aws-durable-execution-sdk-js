import { describe, expect, it, vi } from "vitest";
import { createTestDurableContext } from "../testing/create-test-durable-context";
import { type Operation, OperationSubType } from "../types";
import { OperationStatus, OperationType } from "../types/wire";
import { hashId } from "../utils/step-id-utils/step-id-utils";
import { createErrorObjectFromError } from "../utils/error-object/error-object";
import { TerminationReason } from "../termination-manager/types";
import type { Checkpoint } from "../utils/checkpoint/checkpoint-helper";
import type { InternalDurableContext } from "../types/internal-context";
import {
  ChildContextError,
  DagCycleError,
  DagDuplicateTaskError,
  DagForeignDependencyError,
  DagInvalidTaskNameError,
  DagNotImplementedError,
  DagRegistrationClosedError,
  DagInvalidTriggerRuleError,
} from "../errors/durable-error/durable-error";
import {
  type AnyTaskHandle,
  type DagContext,
  type RegisteredTask,
  type TaskHandle,
  TriggerRule,
  dag,
} from "./index";
import { DagContextImpl } from "./dag-context";
import * as publicSdk from "../index";

function make(options?: Parameters<typeof createTestDurableContext>[0]) {
  const { context, executionContext, storage } =
    createTestDurableContext(options);
  const checkpoint = (context as unknown as { checkpoint: Checkpoint })
    .checkpoint;
  return { context, executionContext, storage, checkpoint };
}

function checkpointCalls(
  checkpoint: Checkpoint,
): Array<
  [string, { Action?: string; Type?: string; SubType?: string; Name?: string }]
> {
  return (checkpoint.checkpoint as ReturnType<typeof vi.fn>).mock
    .calls as Array<
    [
      string,
      { Action?: string; Type?: string; SubType?: string; Name?: string },
    ]
  >;
}

const stepFn = async (): Promise<number> => 1;

function failedDagOperation(
  error: Error,
  name = "dag",
  dagId = "1",
): Operation {
  return {
    Id: hashId(dagId),
    Type: OperationType.CONTEXT,
    Name: name,
    SubType: OperationSubType.DAG,
    Status: OperationStatus.FAILED,
    StartTimestamp: new Date(),
    ContextDetails: { Error: createErrorObjectFromError(error) },
  };
}

async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("Expected promise to reject");
}

async function expectDagNotImplemented(
  promise: Promise<unknown>,
): Promise<void> {
  const error = await rejectionOf(promise);

  expect(error).toBeInstanceOf(DagNotImplementedError);
  expect(error).not.toBeInstanceOf(DagCycleError);
  expect((error as DagNotImplementedError).errorType).toBe(
    "DagNotImplementedError",
  );
}

function expectNoTaskOperations(checkpoint: Checkpoint): void {
  const operationTypes = checkpointCalls(checkpoint).map(
    ([, data]) => data.Type,
  );

  expect(operationTypes).not.toContain(OperationType.STEP);
  expect(operationTypes).not.toContain(OperationType.WAIT);
}

describe("dag registration", () => {
  it("runs the DAG as a child context with subtype Dag", async () => {
    const { context, checkpoint } = make();

    await expect(
      dag(context, "diamond", (d) => {
        d.step("fetch", [], stepFn);
      }),
    ).rejects.toBeInstanceOf(DagNotImplementedError);

    const contextStart = checkpointCalls(checkpoint).find(
      ([, data]) => data.Action === "START",
    );
    expect(contextStart?.[0]).toBe("1");
    expect(contextStart?.[1]).toMatchObject({
      Type: OperationType.CONTEXT,
      SubType: OperationSubType.DAG,
      Name: "diamond",
    });
  });

  it("calls register with a DAG context and supports async registration", async () => {
    const { context } = make();
    const seen: string[] = [];

    await expect(
      dag(context, "async", async (d) => {
        await Promise.resolve();
        d.step("a", [], stepFn);
        seen.push("registered");
      }),
    ).rejects.toBeInstanceOf(DagNotImplementedError);

    expect(seen).toEqual(["registered"]);
  });

  it("closes sync registration before queued microtasks run", async () => {
    const { context } = make();
    let lateError: unknown;

    await expect(
      dag(context, "sync-close", (d) => {
        const a = d.step("a", [], stepFn);
        queueMicrotask(() => {
          try {
            d.step("late", [], stepFn);
          } catch (error) {
            lateError = error;
          }
        });
        return { a };
      }),
    ).rejects.toBeInstanceOf(DagNotImplementedError);

    expect(lateError).toBeInstanceOf(DagRegistrationClosedError);
  });

  it("accepts a chain of data dependencies through graph validation", async () => {
    const { context, checkpoint } = make();
    const task = vi.fn(stepFn);

    await expectDagNotImplemented(
      dag(context, "chain", (d) => {
        const a = d.step("a", [], task);
        const b = d.step("b", [a], task);
        d.step("c", [b], task);
      }),
    );

    expect(task).not.toHaveBeenCalled();
    expectNoTaskOperations(checkpoint);
  });

  it("accepts a diamond of shared data dependencies through graph validation", async () => {
    const { context, checkpoint } = make();
    const task = vi.fn(stepFn);

    await expectDagNotImplemented(
      dag(context, "diamond", (d) => {
        const a = d.step("a", [], task);
        const b = d.step("b", [a], task);
        const c = d.step("c", [a], task);
        d.step("d", [b, c], task);
      }),
    );

    expect(task).not.toHaveBeenCalled();
    expectNoTaskOperations(checkpoint);
  });

  it("accepts an acyclic ordering edge through graph validation", async () => {
    const { context, checkpoint } = make();
    const task = vi.fn(stepFn);

    await expectDagNotImplemented(
      dag(context, "ordering", (d) => {
        const a = d.step("a", [], task);
        d.step("b", [], task).after(a);
      }),
    );

    expect(task).not.toHaveBeenCalled();
    expectNoTaskOperations(checkpoint);
  });

  it("wraps a plain registration error and preserves its message and cause", async () => {
    const { context } = make();
    const original = new Error("registration failed");

    const error = await rejectionOf(
      dag(context, "plain-error", () => {
        throw original;
      }),
    );

    expect(error).toBeInstanceOf(ChildContextError);
    expect(error.message).toBe(original.message);
    const cause = error.cause as Error | undefined;
    expect(cause).toBeInstanceOf(Error);
    expect(cause?.message).toBe(original.message);
  });

  it("computes task IDs from the DAG scope and task name", async () => {
    const { context } = make();
    let taskId: string | undefined;

    await expect(
      dag(context, "ids", (d) => {
        const handle = d.step("fetch", [], stepFn);
        taskId = (handle as unknown as { task: { taskId: string } }).task
          .taskId;
      }),
    ).rejects.toBeInstanceOf(DagNotImplementedError);

    expect(taskId).toBe("1-DAG_NODE_T_fetch");
  });

  it("snapshots the caller's dependency array when a step is registered", async () => {
    const { context } = make();
    let foreign: TaskHandle<string, number> | undefined;

    await expect(
      dag(context, "first", (d) => {
        foreign = d.step("fetch", [], stepFn);
      }),
    ).rejects.toBeInstanceOf(DagNotImplementedError);

    const deps: TaskHandle<string, number>[] = [];
    let storedDeps: readonly AnyTaskHandle[] | undefined;

    await expect(
      dag(context, "snapshot", (d) => {
        const handle = d.step("uses", deps, stepFn);
        storedDeps = (
          handle as unknown as {
            task: { dataDeps: readonly AnyTaskHandle[] };
          }
        ).task.dataDeps;
        deps.push(foreign as TaskHandle<string, number>);
      }),
    ).rejects.toBeInstanceOf(DagNotImplementedError);

    expect(storedDeps).toEqual([]);
  });

  it("runs the stored step starter with its task ID, resolved deps, and native config", async () => {
    const { context, checkpoint } = make();
    const internal = context as unknown as InternalDurableContext;
    const step = vi.spyOn(internal, "_stepWithExplicitId");
    const dagContext = new DagContextImpl(internal, "1", undefined);
    const runIf = (deps: { upstream: number | undefined }): boolean =>
      deps.upstream === 7;
    let receivedDeps: { upstream: number | undefined } | undefined;
    let receivedStepContext: unknown;

    const upstream = dagContext.step("upstream", [], stepFn);
    const handle = dagContext.step(
      "fetch",
      [upstream],
      async (deps, stepContext) => {
        receivedDeps = deps;
        receivedStepContext = stepContext;
        return deps.upstream;
      },
      { subType: "DagStep", runIf },
    );
    const task = (handle as unknown as { task: RegisteredTask }).task;

    expect(task.runIf).toBe(runIf);
    await expect(task.start(task.taskId, { upstream: 7 })).resolves.toBe(7);

    expect(receivedDeps).toEqual({ upstream: 7 });
    expect(receivedStepContext).toBeDefined();
    expect(step).toHaveBeenCalledWith(
      "1-DAG_NODE_T_fetch",
      "fetch",
      expect.any(Function),
      { subType: "DagStep" },
    );

    const nativeStart = checkpointCalls(checkpoint).find(
      ([, data]) => data.Action === "START" && data.Type === OperationType.STEP,
    );
    expect(nativeStart?.[0]).toBe("1-DAG_NODE_T_fetch");
    expect(nativeStart?.[1]).toMatchObject({
      Name: "fetch",
      SubType: "DagStep",
    });
  });

  it("rejects an invalid task name", async () => {
    const { context } = make();
    const invalidNames = [
      "",
      "has-dash",
      "has space",
      "a".repeat(101),
      "badDAG_NODE_T_name",
    ];

    for (const name of invalidNames) {
      await expect(
        dag(context, "invalid", (d) => {
          d.step(name, [], stepFn);
        }),
      ).rejects.toBeInstanceOf(DagInvalidTaskNameError);
    }
  });

  it("rejects non-string task names before duplicate detection", () => {
    const { context } = make();
    const internal = context as unknown as InternalDurableContext;
    const dagContext = new DagContextImpl(internal, "1", undefined);
    dagContext.step("a", [], stepFn);

    expect(() =>
      dagContext.step(new String("a") as unknown as string, [], stepFn),
    ).toThrow(DagInvalidTaskNameError);
    expect(() => dagContext.step(42 as unknown as string, [], stepFn)).toThrow(
      DagInvalidTaskNameError,
    );
    expect(dagContext.registration.tasks).toHaveLength(1);
  });

  it("rejects a task name that cannot be converted to a string", async () => {
    const { context } = make();
    const name = Object.create(null) as string;

    const error = await rejectionOf(
      dag(context, "null-prototype-name", (d) => {
        d.step(name, [], stepFn);
      }),
    );

    expect(error).toBeInstanceOf(DagInvalidTaskNameError);
    expect(error.message).toContain("of type object");
  });

  it("rejects a trigger rule that cannot be converted to a string", async () => {
    const { context } = make();
    const rule = Object.create(null) as TriggerRule;

    const error = await rejectionOf(
      dag(context, "null-prototype-rule", (d) => {
        d.step("a", [], stepFn).triggerRule(rule);
      }),
    );

    expect(error).toBeInstanceOf(DagInvalidTriggerRuleError);
    expect(error.message).toContain("of type object");
  });

  it("visits each task once in a chain of diamonds", async () => {
    const { context } = make();

    // Each diamond doubles the number of paths. Without the visited check,
    // 30 diamonds mean about 2^30 visits.
    await expectDagNotImplemented(
      dag(context, "diamonds", (d) => {
        let top: AnyTaskHandle = d.step("top0", [], stepFn);
        for (let i = 0; i < 30; i++) {
          const left = d.step(`left${i}`, [top], stepFn);
          const right = d.step(`right${i}`, [top], stepFn);
          top = d.step(`top${i + 1}`, [left, right], stepFn);
        }
      }),
    );
  }, 10_000);

  it("validates a deep valid chain without overflowing the call stack", async () => {
    const { context } = make();

    await expectDagNotImplemented(
      dag(context, "deep", (d) => {
        // All handles exist before any edge, so the first search from t0
        // walks the whole chain.
        const handles: AnyTaskHandle[] = [];
        for (let i = 0; i < 20000; i++) {
          handles.push(d.step(`t${i}`, [], stepFn));
        }
        for (let i = 0; i < handles.length - 1; i++) {
          // biome-ignore lint/style/noNonNullAssertion: both indexes are in range.
          handles[i]!.after(handles[i + 1]!);
        }
      }),
    );
  });

  it.each([
    [
      "map item",
      async (
        context: ReturnType<typeof make>["context"],
        register: (d: DagContext) => void,
      ) => {
        await context.map("m", [1], async (child) => {
          await dag(child, "d", register).catch(() => undefined);
        });
      },
    ],
    [
      "parallel branch",
      async (
        context: ReturnType<typeof make>["context"],
        register: (d: DagContext) => void,
      ) => {
        await context.parallel("p", [
          async (branch) => {
            await dag(branch, "d", register).catch(() => undefined);
          },
        ]);
      },
    ],
  ])("uses the unhashed logical chain for a DAG in a %s", async (_, run) => {
    const { context, checkpoint } = make();
    let taskId: string | undefined;

    await run(context, (d) => {
      const handle = d.step("a", [], stepFn);
      taskId = (handle as unknown as { task: { taskId: string } }).task.taskId;
    });

    // The container is 1, its item or branch is 1-1, and the DAG is 1-1-1.
    expect(taskId).toBe("1-1-1-DAG_NODE_T_a");
    const dagStart = checkpointCalls(checkpoint).find(
      ([, data]) => data.SubType === OperationSubType.DAG,
    );
    expect(dagStart?.[0]).toBe("1-1-1");
  });

  it("accepts a valid 100-character task name", async () => {
    const { context } = make();
    const name = "a".repeat(100);

    await expect(
      dag(context, "valid", (d) => {
        d.step(name, [], stepFn);
      }),
    ).rejects.toBeInstanceOf(DagNotImplementedError);
  });

  it("rejects a duplicate task name", async () => {
    const { context } = make();

    await expect(
      dag(context, "duplicate", (d) => {
        d.step("same", [], stepFn);
        d.step("same", [], stepFn);
      }),
    ).rejects.toBeInstanceOf(DagDuplicateTaskError);
  });

  it("keeps the first registration error when register catches errors", async () => {
    const { context } = make();
    let duplicateError: unknown;
    let invalidNameError: unknown;

    const error = await rejectionOf(
      dag(context, "caught-errors", (d) => {
        d.step("same", [], stepFn);
        try {
          d.step("same", [], stepFn);
        } catch (error) {
          duplicateError = error;
        }
        try {
          d.step("bad-name", [], stepFn);
        } catch (error) {
          invalidNameError = error;
        }
        d.step("later", [], stepFn);
      }),
    );

    expect(duplicateError).toBeInstanceOf(DagDuplicateTaskError);
    expect(invalidNameError).toBeInstanceOf(DagInvalidTaskNameError);
    expect(error).toBeInstanceOf(DagDuplicateTaskError);
  });

  it("keeps a caught foreign ordering dependency error", async () => {
    const { context } = make();
    let foreign: TaskHandle<string, number> | undefined;
    let caught: unknown;

    await expect(
      dag(context, "first", (d) => {
        foreign = d.step("fetch", [], stepFn);
      }),
    ).rejects.toBeInstanceOf(DagNotImplementedError);

    const error = await rejectionOf(
      dag(context, "caught-after", (d) => {
        const a = d.step("a", [], stepFn);
        try {
          a.after(foreign as TaskHandle<string, number>);
        } catch (e) {
          caught = e;
        }
      }),
    );

    expect(caught).toBeInstanceOf(DagForeignDependencyError);
    expect(error).toBeInstanceOf(DagForeignDependencyError);
  });

  it("keeps a caught unsupported trigger rule error", async () => {
    const { context } = make();
    let caught: unknown;

    const error = await rejectionOf(
      dag(context, "caught-rule", (d) => {
        const a = d.step("a", [], stepFn);
        try {
          a.triggerRule(TriggerRule.ALL_DONE);
        } catch (e) {
          caught = e;
        }
      }),
    );

    expect(caught).toBeInstanceOf(DagInvalidTriggerRuleError);
    expect(error).toBeInstanceOf(DagInvalidTriggerRuleError);
  });

  it("records a caught late-registration error on a closed DAG context", () => {
    const { context } = make();
    const internal = context as unknown as InternalDurableContext;
    const dagContext = new DagContextImpl(internal, "1", undefined);
    dagContext.close();

    expect(() => dagContext.step("late", [], stepFn)).toThrow(
      DagRegistrationClosedError,
    );
    expect(() => dagContext.validate()).toThrow(DagRegistrationClosedError);
  });

  it("fails the execution for a late call only after the DAG ends", () => {
    const { context } = make();
    const internal = context as unknown as InternalDurableContext;
    const failExecution = vi.fn();
    const dagContext = new DagContextImpl(
      internal,
      "1",
      undefined,
      failExecution,
    );

    dagContext.close();
    expect(() => dagContext.step("closed", [], stepFn)).toThrow(
      DagRegistrationClosedError,
    );
    expect(failExecution).not.toHaveBeenCalled();

    dagContext.end();
    expect(() => dagContext.step("ended", [], stepFn)).toThrow(
      DagRegistrationClosedError,
    );
    expect(failExecution).toHaveBeenCalledTimes(1);
    expect(failExecution.mock.calls[0]?.[0]).toBeInstanceOf(
      DagRegistrationClosedError,
    );
  });

  it("raises a caught registration error before a later cycle", async () => {
    const { context } = make();

    const error = await rejectionOf(
      dag(context, "caught-then-cycle", (d) => {
        const a = d.step("a", [], stepFn);
        try {
          d.step("a", [], stepFn);
        } catch {
          // The recorded error still fails the DAG.
        }
        const b = d.step("b", [a], stepFn);
        a.after(b);
      }),
    );

    expect(error).toBeInstanceOf(DagDuplicateTaskError);
  });

  it("rejects a foreign handle in the second dependency position", async () => {
    const { context } = make();
    let foreign: TaskHandle<string, number> | undefined;

    await expect(
      dag(context, "first", (d) => {
        foreign = d.step("fetch", [], stepFn);
      }),
    ).rejects.toBeInstanceOf(DagNotImplementedError);

    await expect(
      dag(context, "second-data", (d) => {
        const a = d.step("a", [], stepFn);
        d.step("uses", [a, foreign as TaskHandle<string, number>], stepFn);
      }),
    ).rejects.toBeInstanceOf(DagForeignDependencyError);

    await expect(
      dag(context, "second-ordering", (d) => {
        const a = d.step("a", [], stepFn);
        d.step("uses", [], stepFn).after(
          a,
          foreign as TaskHandle<string, number>,
        );
      }),
    ).rejects.toBeInstanceOf(DagForeignDependencyError);
  });

  it("adds every handle passed to after", async () => {
    const { context } = make();

    await expect(
      dag(context, "after-many", (d) => {
        const a = d.step("a", [], stepFn);
        const b = d.step("b", [a], stepFn);
        const c = d.step("c", [], stepFn);
        a.after(c, b);
      }),
    ).rejects.toBeInstanceOf(DagCycleError);
  });

  it("chains a supported trigger rule call", async () => {
    const { context } = make();
    let chained = false;

    await expect(
      dag(context, "chain-rule", (d) => {
        const a = d.step("a", [], stepFn);
        const b = d.step("b", [], stepFn);
        chained = b.triggerRule(TriggerRule.ALL_SUCCESS).after(a) === b;
      }),
    ).rejects.toBeInstanceOf(DagNotImplementedError);

    expect(chained).toBe(true);
  });

  it("rejects a handle from another DAG as a data dependency", async () => {
    const { context } = make();
    let foreign: TaskHandle<string, number> | undefined;

    await expect(
      dag(context, "first", (d) => {
        foreign = d.step("fetch", [], stepFn);
      }),
    ).rejects.toBeInstanceOf(DagNotImplementedError);

    await expect(
      dag(context, "second", (d) => {
        d.step("uses", [foreign as TaskHandle<string, number>], stepFn);
      }),
    ).rejects.toBeInstanceOf(DagForeignDependencyError);
  });

  it("rejects a handle from another DAG as an ordering dependency", async () => {
    const { context } = make();
    let foreign: TaskHandle<string, number> | undefined;

    await expect(
      dag(context, "first", (d) => {
        foreign = d.step("fetch", [], stepFn);
      }),
    ).rejects.toBeInstanceOf(DagNotImplementedError);

    await expect(
      dag(context, "second", (d) => {
        d.step("uses", [], stepFn).after(foreign as TaskHandle<string, number>);
      }),
    ).rejects.toBeInstanceOf(DagForeignDependencyError);
  });

  it("rejects a handle that this registration did not create", async () => {
    const { context } = make();
    const fake = {
      after: () => fake,
      triggerRule: () => fake,
    } as unknown as AnyTaskHandle;

    await expect(
      dag(context, "fake", (d) => {
        d.step("uses", [fake], stepFn);
      }),
    ).rejects.toBeInstanceOf(DagForeignDependencyError);
  });

  it("rejects a dependency cycle that uses ordering edges", async () => {
    const { context } = make();

    await expect(
      dag(context, "cycle", (d) => {
        const a = d.step("a", [], stepFn);
        const b = d.step("b", [a], stepFn);
        a.after(b);
      }),
    ).rejects.toBeInstanceOf(DagCycleError);
  });

  it("rejects a self-cycle", async () => {
    const { context } = make();

    await expect(
      dag(context, "self", (d) => {
        const a = d.step("a", [], stepFn);
        a.after(a);
      }),
    ).rejects.toBeInstanceOf(DagCycleError);
  });

  it("rejects an unsupported trigger rule", async () => {
    const { context } = make();

    await expect(
      dag(context, "rule", (d) => {
        d.step("a", [], stepFn).triggerRule(TriggerRule.ALL_DONE);
      }),
    ).rejects.toBeInstanceOf(DagInvalidTriggerRuleError);
  });

  it("rejects an unsupported default trigger rule", async () => {
    const { context } = make();

    await expect(
      dag(
        context,
        "rule",
        (d) => {
          d.step("a", [], stepFn);
        },
        { defaultTriggerRule: TriggerRule.ALL_DONE },
      ),
    ).rejects.toBeInstanceOf(DagInvalidTriggerRuleError);
  });

  it("writes no task operation events when registration fails", async () => {
    const { context, checkpoint } = make();

    await expect(
      dag(context, "no-tasks", (d) => {
        d.step("a", [], stepFn);
        d.step("a", [], stepFn);
      }),
    ).rejects.toBeInstanceOf(DagDuplicateTaskError);

    const operationTypes = checkpointCalls(checkpoint).map(
      ([, data]) => data.Type,
    );
    expect(operationTypes).not.toContain(OperationType.STEP);
    expect(operationTypes).not.toContain(OperationType.WAIT);
  });

  it("fails a late task method call with DagRegistrationClosedError", async () => {
    const { context } = make();
    let saved: DagContext | undefined;

    await expect(
      dag(context, "late", (d) => {
        saved = d;
      }),
    ).rejects.toBeInstanceOf(DagNotImplementedError);

    expect(() => saved?.step("late", [], stepFn)).toThrow(
      DagRegistrationClosedError,
    );
  });

  it("fails a late handle mutation with DagRegistrationClosedError", async () => {
    const { context } = make();
    let saved: TaskHandle<string, number> | undefined;

    await expect(
      dag(context, "late-handle", (d) => {
        saved = d.step("a", [], stepFn);
      }),
    ).rejects.toBeInstanceOf(DagNotImplementedError);

    expect(() => saved?.after()).toThrow(DagRegistrationClosedError);
    expect(() => saved?.triggerRule(TriggerRule.ALL_SUCCESS)).toThrow(
      DagRegistrationClosedError,
    );
  });

  it("fails an outer-context operation inside register with the context-usage error", async () => {
    const { context, executionContext } = make();
    const terminate = vi.spyOn(
      executionContext.terminationManager,
      "terminate",
    );

    await expect(
      dag(context, "misuse", (d) => {
        void context.step("outer", stepFn);
        d.step("a", [], stepFn);
      }),
    ).rejects.toBeInstanceOf(DagNotImplementedError);

    expect(terminate).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: TerminationReason.CONTEXT_VALIDATION_ERROR,
        message: expect.stringMatching(
          /^Context usage error.*parent or sibling context/,
        ),
      }),
    );
  });

  it("exposes dag, task, and late-registration internals only outside the entry point", () => {
    expect("dag" in publicSdk).toBe(false);
    expect("task" in publicSdk).toBe(false);
    expect("DagRegistrationClosedError" in publicSdk).toBe(false);
    expect("DagContext" in publicSdk).toBe(false);
    expect(typeof dag).toBe("function");
  });
});

describe("DAG error reconstruction", () => {
  type ErrorConstructor = new (
    message?: string,
    cause?: Error,
    errorData?: string,
  ) => Error;

  const cases: Array<[string, Error, ErrorConstructor]> = [
    [
      "DagInvalidTaskNameError",
      new DagInvalidTaskNameError("bad name"),
      DagInvalidTaskNameError,
    ],
    [
      "DagDuplicateTaskError",
      new DagDuplicateTaskError("duplicate"),
      DagDuplicateTaskError,
    ],
    [
      "DagForeignDependencyError",
      new DagForeignDependencyError("foreign"),
      DagForeignDependencyError,
    ],
    ["DagCycleError", new DagCycleError("cycle"), DagCycleError],
    [
      "DagRegistrationClosedError",
      new DagRegistrationClosedError("closed"),
      DagRegistrationClosedError,
    ],
  ];

  it.each(cases)(
    "rebuilds %s from a failed DAG checkpoint",
    async (_, error, type) => {
      const operation = failedDagOperation(error);
      const { context } = make({ existingOperations: [operation] });

      await expect(dag(context, "dag", () => {})).rejects.toBeInstanceOf(type);
    },
  );

  it("wraps a plain registration error rebuilt from a failed DAG checkpoint", async () => {
    const original = new Error("registration failed");
    const register = vi.fn(() => {
      throw original;
    });
    const operation = failedDagOperation(original);
    const { context } = make({ existingOperations: [operation] });

    const error = await rejectionOf(dag(context, "dag", register));

    expect(error).toBeInstanceOf(ChildContextError);
    expect(error.message).toBe(original.message);
    const cause = error.cause as Error | undefined;
    expect(cause).toBeInstanceOf(Error);
    expect(cause?.message).toBe(original.message);
    expect(register).not.toHaveBeenCalled();
  });

  it("rebuilds the unsupported trigger rule error from a failed DAG checkpoint", async () => {
    const operation = failedDagOperation(
      new DagInvalidTriggerRuleError("unsupported"),
    );
    const { context } = make({ existingOperations: [operation] });

    await expect(dag(context, "dag", () => {})).rejects.toBeInstanceOf(
      DagInvalidTriggerRuleError,
    );
  });
});
