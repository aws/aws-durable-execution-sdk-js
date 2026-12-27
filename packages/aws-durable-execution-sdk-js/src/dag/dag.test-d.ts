// Type-level tests for the DAG registration API.
//
// `tsc --noEmit` (`npm run typecheck`) checks this file. Vitest does not run
// it. A failing `expectTypeOf` or an unused `@ts-expect-error` fails the
// typecheck.

import { expectTypeOf } from "vitest";
import type {
  AnyTaskHandle,
  DagCompletionReason,
  DagConfig,
  DagContext,
  DagRegister,
  DagResult,
  DepsMap,
  ResultOf,
  SkipReason,
  TaskExecution,
  TaskHandle,
  TaskStatus,
} from "./index";
import type { DurableContext, DurablePromise } from "../index";
import { dag } from "./index";

// The package entry point must not expose the internal task path or its types.
// @ts-expect-error `task` is internal.
type InternalTask = typeof import("../index").task;
// @ts-expect-error `ResolvedDeps` is internal.
type InternalResolvedDeps = import("../index").ResolvedDeps;
// @ts-expect-error `TaskStart` is internal.
type InternalTaskStart = import("../index").TaskStart;
// @ts-expect-error `RegisteredTask` is internal.
type InternalRegisteredTask = import("../index").RegisteredTask;

declare const d: DagContext;

const fetch = d.step("fetch", [], async (_deps, _ctx) => 1);
expectTypeOf(fetch).toEqualTypeOf<TaskHandle<"fetch", number>>();

const label = d.step("label", [], async (_deps, _ctx) => "value");
expectTypeOf(label).toEqualTypeOf<TaskHandle<"label", string>>();

// The callback receives resolved deps first, also with no data dependencies.
d.step("empty", [], async (deps) => {
  expectTypeOf(deps).toEqualTypeOf<DepsMap<readonly []>>();
  return true;
});

// Deps types flow into the callback and are keyed by task name.
d.step("combined", [fetch, label], async (deps) => {
  expectTypeOf(deps.fetch).toEqualTypeOf<number | undefined>();
  expectTypeOf(deps.label).toEqualTypeOf<string | undefined>();
  // @ts-expect-error Only registered data dependency names are present.
  void deps.missing;
  return deps.fetch ?? 0;
});

// Ordering-only dependencies do not add a deps key.
d.step("ordered", [], async (deps) => {
  // @ts-expect-error `.after` does not add a resolved deps entry.
  void deps.fetch;
  return 1;
}).after(fetch);

expectTypeOf(fetch.after(label)).toEqualTypeOf<TaskHandle<"fetch", number>>();

// The DAG entry point carries the handle record into the result type.
declare const context: DurableContext;
const dagPromise = dag(context, "typed", (dagContext) => {
  const typedFetch = dagContext.step("fetch", [], async () => 1);
  return { typedFetch };
});
expectTypeOf(dagPromise).toEqualTypeOf<
  DurablePromise<DagResult<{ typedFetch: TaskHandle<"fetch", number> }>>
>();

// Spec 2.1 accepts only a handle record, `void`, or a promise of those.
// @ts-expect-error A non-handle return is rejected.
dag(context, "non-handle", () => 42);
// @ts-expect-error A non-handle record is rejected.
dag(context, "non-handle-record", () => ({ task: 123 }));
// @ts-expect-error A record that mixes handles and non-handles is rejected.
dag(context, "mixed", (dagContext) => ({
  valid: dagContext.step("valid", [], async () => 1),
  invalid: 123,
}));

// Async registration keeps the handle record in the result type.
const asyncHandlesDag = dag(context, "async-handles", async (dagContext) => {
  const asyncFetch = dagContext.step("asyncFetch", [], async () => 1);
  return { asyncFetch };
});
expectTypeOf(asyncHandlesDag).toEqualTypeOf<
  DurablePromise<DagResult<{ asyncFetch: TaskHandle<"asyncFetch", number> }>>
>();

// A registration callback can return a dynamically assembled handle record
// whose result types are erased. The result entries remain readable as unknown.
declare const erasedHandles: Record<string, AnyTaskHandle>;
const erasedDag = dag(context, "erased-handles", () => erasedHandles);
expectTypeOf(erasedDag).toEqualTypeOf<
  DurablePromise<DagResult<Record<string, AnyTaskHandle>>>
>();
declare const erasedResult: Awaited<typeof erasedDag>;
expectTypeOf(erasedResult.tasks.foo?.result).toEqualTypeOf<unknown>();
expectTypeOf<ResultOf<AnyTaskHandle>>().toEqualTypeOf<unknown>();

// Trigger rules arrive with the scheduler. The registration API has none.
expectTypeOf<
  "triggerRule" extends keyof AnyTaskHandle ? true : false
>().toEqualTypeOf<false>();
expectTypeOf<
  "defaultTriggerRule" extends keyof DagConfig ? true : false
>().toEqualTypeOf<false>();

// An explicitly supplied handle type still infers the returned handles.
const explicitDag = dag<{ explicit: TaskHandle<"explicit", number> }>(
  context,
  "explicit",
  (dagContext) => ({
    explicit: dagContext.step("explicit", [], async () => 1),
  }),
);
expectTypeOf(explicitDag).toEqualTypeOf<
  DurablePromise<DagResult<{ explicit: TaskHandle<"explicit", number> }>>
>();

expectTypeOf<DagCompletionReason>().toEqualTypeOf<
  "ALL_COMPLETED" | "COMPLETED_WITH_FAILURES"
>();
expectTypeOf<TaskStatus>().toEqualTypeOf<"SUCCEEDED" | "FAILED" | "SKIPPED">();
expectTypeOf<SkipReason>().toEqualTypeOf<
  "TRIGGER_RULE" | "UPSTREAM_FAILED" | "RUN_IF_PREDICATE"
>();

// A DAG has no completion config. It runs every task its rules allow.
expectTypeOf<
  "completionConfig" extends keyof DagConfig ? true : false
>().toEqualTypeOf<false>();

declare const result: DagResult<{
  typedFetch: TaskHandle<"fetch", number>;
}>;
// `tasks` is keyed by task name, not by the key in the returned record.
expectTypeOf(result.tasks.fetch.result).toEqualTypeOf<number | undefined>();
expectTypeOf(result.tasks.fetch.status).toEqualTypeOf<TaskStatus>();
expectTypeOf(result.tasks.typedFetch).toEqualTypeOf<
  TaskExecution<unknown> | undefined
>();
expectTypeOf(result.tasks.other?.result).toEqualTypeOf<unknown>();

// A name that is not one fixed string adds no typed entry, so other names stay
// optional and `unknown`.
declare const builtResult: DagResult<{
  charge: TaskHandle<`charge_${string}`, number>;
  notify: TaskHandle<"notify", string>;
}>;
expectTypeOf(builtResult.tasks.notify.result).toEqualTypeOf<
  string | undefined
>();
expectTypeOf(builtResult.tasks.charge_1).toEqualTypeOf<
  TaskExecution<unknown> | undefined
>();
expectTypeOf(builtResult.tasks.chrage).toEqualTypeOf<
  TaskExecution<unknown> | undefined
>();
declare const stringResult: DagResult<{
  any: TaskHandle<string, number>;
  notify: TaskHandle<"notify", string>;
}>;
expectTypeOf(stringResult.tasks.notify.result).toEqualTypeOf<
  string | undefined
>();
expectTypeOf(stringResult.tasks.other).toEqualTypeOf<
  TaskExecution<unknown> | undefined
>();
declare const unionResult: DagResult<{
  pick: TaskHandle<"fast" | "slow", number>;
}>;
expectTypeOf(unionResult.tasks.fast).toEqualTypeOf<
  TaskExecution<unknown> | undefined
>();
expectTypeOf(unionResult.tasks.slow).toEqualTypeOf<
  TaskExecution<unknown> | undefined
>();

// A handle typed only as `AnyTaskHandle` adds no required entry.
declare const anyResult: DagResult<{ any: AnyTaskHandle }>;
expectTypeOf(anyResult.tasks.any).toEqualTypeOf<
  TaskExecution<unknown> | undefined
>();

// A separately typed registration callback may return `void` or
// `Promise<void>`; spec 2.1 allows both forms.
const syncVoidRegister: (ctx: DagContext) => void = (dagContext) => {
  dagContext.step("sync", [], async () => 1);
};
const asyncVoidRegister: (ctx: DagContext) => Promise<void> = async (
  dagContext,
) => {
  dagContext.step("async", [], async () => 1);
};

const syncVoidDag = dag(context, "sync-void", syncVoidRegister);
expectTypeOf(syncVoidDag).toEqualTypeOf<
  DurablePromise<DagResult<Record<never, never>>>
>();
const asyncVoidDag = dag(context, "async-void", asyncVoidRegister);
expectTypeOf(asyncVoidDag).toEqualTypeOf<
  DurablePromise<DagResult<Record<never, never>>>
>();

// Both void forms leave every task name on the unknown-result fallback.
declare const syncVoidResult: Awaited<typeof syncVoidDag>;
expectTypeOf(syncVoidResult.tasks.anyName?.result).toEqualTypeOf<unknown>();
declare const asyncVoidResult: Awaited<typeof asyncVoidDag>;
expectTypeOf(asyncVoidResult.tasks.anyName?.result).toEqualTypeOf<unknown>();

// The default handle map of `DagResult` itself also has no known keys.
declare const defaultResult: DagResult;
expectTypeOf(defaultResult.tasks.anyName?.result).toEqualTypeOf<unknown>();

// Both forms satisfy a registration type that names a handle record.
const syncVoidTyped: DagRegister<{ a: TaskHandle<"a", number> }> =
  syncVoidRegister;
expectTypeOf(syncVoidTyped).toEqualTypeOf<
  DagRegister<{ a: TaskHandle<"a", number> }>
>();
const asyncVoidTyped: DagRegister<{ a: TaskHandle<"a", number> }> =
  asyncVoidRegister;
expectTypeOf(asyncVoidTyped).toEqualTypeOf<
  DagRegister<{ a: TaskHandle<"a", number> }>
>();
