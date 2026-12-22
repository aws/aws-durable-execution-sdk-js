import {
  DurableContext,
  createClassSerdes,
  withDurableExecution,
} from "@aws/durable-execution-sdk-js";
import {
  ExecutionStatus,
  LocalDurableTestRunner,
} from "@aws/durable-execution-sdk-js-testing";

// End-to-end checks for ctx.promise.* through the local runner.

class Money {
  cents = 0;
  format(): string {
    return `$${(this.cents / 100).toFixed(2)}`;
  }
}
const moneySerdes = createClassSerdes(Money);
const money = (cents: number): Money => Object.assign(new Money(), { cents });

describe("ctx.promise.*", () => {
  beforeAll(() =>
    LocalDurableTestRunner.setupTestEnvironment({ skipTime: true }),
  );
  afterAll(() => LocalDurableTestRunner.teardownTestEnvironment());

  it("returns each member's own value, with its class methods, on every invocation", async () => {
    const seen: string[] = [];
    const handler = withDurableExecution(
      async (_event: unknown, ctx: DurableContext) => {
        const a = ctx.step("a", async () => money(100), {
          serdes: moneySerdes,
        });
        const b = ctx.step("b", async () => money(200), {
          serdes: moneySerdes,
        });
        const [pa, pb] = await ctx.promise.all([a, b]);
        seen.push(pa.format() + pb.format());
        await ctx.wait("pause", { seconds: 1 });
        return pa.format() + pb.format();
      },
    );
    const runner = new LocalDurableTestRunner({ handlerFunction: handler });
    const execution = await runner.run();

    expect(execution.getStatus()).toBe(ExecutionStatus.SUCCEEDED);
    expect(execution.getResult()).toBe("$1.00$2.00");
    expect(execution.getInvocations().length).toBeGreaterThanOrEqual(2);
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen.every((value) => value === "$1.00$2.00")).toBe(true);
  });

  it("keeps BatchResult methods through a combinator on every invocation", async () => {
    const seen: unknown[] = [];
    const handler = withDurableExecution(
      async (_event: unknown, ctx: DurableContext) => {
        const batch = ctx.map("m", [1, 2], async (c, n) =>
          c.step(async () => n),
        );
        const [result] = await ctx.promise.all([batch]);
        seen.push(result);
        await ctx.wait("pause", { seconds: 1 });
        return result.hasFailure;
      },
    );
    const runner = new LocalDurableTestRunner({ handlerFunction: handler });
    const execution = await runner.run();

    expect(execution.getResult()).toBe(false);
    expect(execution.getInvocations().length).toBeGreaterThanOrEqual(2);
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(
      seen.every(
        (result) => (result as { hasFailure: boolean }).hasFailure === false,
      ),
    ).toBe(true);
  });

  it("allows a combinator inside another combinator across replay", async () => {
    const seen: string[] = [];
    const handler = withDurableExecution(
      async (_event: unknown, ctx: DurableContext) => {
        const a = ctx.step("a", async () => 1);
        const b = ctx.step("b", async () => 2);
        const c = ctx.step("c", async () => 3);
        const result = await ctx.promise.all([ctx.promise.race([a, b]), c]);
        seen.push(JSON.stringify(result));
        await ctx.wait("pause", { seconds: 1 });
        return result;
      },
    );
    const runner = new LocalDurableTestRunner({ handlerFunction: handler });
    const execution = await runner.run();

    expect(execution.getStatus()).toBe(ExecutionStatus.SUCCEEDED);
    expect(execution.getResult()).toEqual([1, 3]);
    expect(execution.getInvocations().length).toBeGreaterThanOrEqual(2);
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen.every((value) => value === "[1,3]")).toBe(true);
  });

  it("allows awaiting a combinator inside a child context across replay", async () => {
    const seen: string[] = [];
    const handler = withDurableExecution(
      async (_event: unknown, ctx: DurableContext) => {
        const a = ctx.step("a", async () => 1);
        const p = ctx.promise.all([a]);
        const result = await ctx.runInChildContext("x", async () => await p);
        seen.push(JSON.stringify(result));
        await ctx.wait("pause", { seconds: 1 });
        return result;
      },
    );
    const runner = new LocalDurableTestRunner({ handlerFunction: handler });
    const execution = await runner.run();

    expect(execution.getStatus()).toBe(ExecutionStatus.SUCCEEDED);
    expect(execution.getResult()).toEqual([1]);
    expect(execution.getInvocations().length).toBeGreaterThanOrEqual(2);
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen.every((value) => value === "[1]")).toBe(true);
  });

  it("keeps the winner index through a custom default serdes", async () => {
    const handler = withDurableExecution(
      async (_event: unknown, ctx: DurableContext) => {
        ctx.configureSerdes({ defaultSerdes: createClassSerdes(Money) });
        const a = ctx.step("a", async () => money(100), {
          serdes: moneySerdes,
        });
        const b = ctx.step("b", async () => money(200), {
          serdes: moneySerdes,
        });
        const raced = await ctx.promise.race([a, b]);
        const anyWinner = await ctx.promise.any([a, b]);
        const all = await ctx.promise.all([a, b]);
        await ctx.wait("pause", { seconds: 1 });
        return raced.format() + anyWinner.format() + all[1].format();
      },
    );
    const runner = new LocalDurableTestRunner({ handlerFunction: handler });
    const execution = await runner.run();

    expect(execution.getStatus()).toBe(ExecutionStatus.SUCCEEDED);
    expect(execution.getResult()).toBe("$1.00$1.00$2.00");
  });

  it("replays allSettled with the member's own error", async () => {
    const seen: string[] = [];
    const handler = withDurableExecution(
      async (_event: unknown, ctx: DurableContext) => {
        const ok = ctx.step("ok", async () => 1);
        const failed = ctx.runInChildContext("failed", async () => {
          throw new Error("boom");
        });
        const results = await ctx.promise.allSettled([ok, failed]);
        const reason = (results[1] as PromiseRejectedResult).reason;
        seen.push(`${reason?.name}: ${reason?.message}`);
        await ctx.wait("pause", { seconds: 1 });
        return results[0].status;
      },
    );
    const runner = new LocalDurableTestRunner({ handlerFunction: handler });
    const execution = await runner.run();

    expect(execution.getResult()).toBe("fulfilled");
    expect(execution.getInvocations().length).toBeGreaterThanOrEqual(2);
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen.every((value) => value.includes("boom"))).toBe(true);
  });

  it("replays a finished race with its recorded winner under childOperationsDepth", async () => {
    const seen: string[] = [];
    const handler = withDurableExecution(
      async (_event: unknown, ctx: DurableContext) => {
        const winner = await ctx.promise.race("race", [
          ctx.step("slow", async () => {
            await new Promise((resolve) => setTimeout(resolve, 50));
            return "slow";
          }),
          ctx.step("fast", async () => "fast"),
        ]);
        seen.push(winner);
        await ctx.step(`handle-${winner}`, async () => winner);
        await ctx.wait("pause", { seconds: 1 });
        return winner;
      },
      { pluginsConfig: { childOperationsDepth: 1 } },
    );
    const runner = new LocalDurableTestRunner({ handlerFunction: handler });
    const execution = await runner.run();

    expect(execution.getStatus()).toBe(ExecutionStatus.SUCCEEDED);
    expect(execution.getResult()).toBe("fast");
    expect(execution.getInvocations().length).toBeGreaterThanOrEqual(2);
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen.every((value) => value === "fast")).toBe(true);
  });
});
