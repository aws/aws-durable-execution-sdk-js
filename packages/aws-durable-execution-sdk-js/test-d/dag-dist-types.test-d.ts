// Type tests for the DAG types in the built declarations.
//
// `npm run typecheck:dist-types` checks this file after `npm run build`. The
// build strips `@internal` members, so this file reads `dist-types`, not `src`.

import { expectTypeOf } from "vitest";
import type { DagContext, TaskHandle } from "../dist-types/dag/index";

declare const d: DagContext;

const a = d.step("a", [], async () => 42);
expectTypeOf(a).toEqualTypeOf<TaskHandle<"a", number>>();

const b = d.step("b", [], async () => "sent");
// @ts-expect-error A handle keeps its task name and result type.
const wrong: TaskHandle<"a", number> = b;
void wrong;

d.step("c", [a, b], async (deps) => {
  expectTypeOf(deps.a).toEqualTypeOf<number | undefined>();
  expectTypeOf(deps.b).toEqualTypeOf<string | undefined>();
  return 1;
});
