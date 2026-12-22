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

  it("returns each member's own value, with its class methods", async () => {
    const handler = withDurableExecution(
      async (_event: unknown, ctx: DurableContext) => {
        const a = ctx.step("a", async () => money(100), {
          serdes: moneySerdes,
        });
        const b = ctx.step("b", async () => money(200), {
          serdes: moneySerdes,
        });
        const [pa, pb] = await ctx.promise.all([a, b]);
        return pa.format() + pb.format();
      },
    );
    const runner = new LocalDurableTestRunner({ handlerFunction: handler });
    const execution = await runner.run();

    expect(execution.getStatus()).toBe(ExecutionStatus.SUCCEEDED);
    expect(execution.getResult()).toBe("$1.00$2.00");
  });

  it("keeps BatchResult methods through a combinator", async () => {
    const handler = withDurableExecution(
      async (_event: unknown, ctx: DurableContext) => {
        const batch = ctx.map("m", [1, 2], async (c, n) =>
          c.step(async () => n),
        );
        const [result] = await ctx.promise.all([batch]);
        return result.hasFailure;
      },
    );
    const runner = new LocalDurableTestRunner({ handlerFunction: handler });
    const execution = await runner.run();

    expect(execution.getResult()).toBe(false);
  });

  it("allows a combinator inside another combinator", async () => {
    const handler = withDurableExecution(
      async (_event: unknown, ctx: DurableContext) => {
        const a = ctx.step("a", async () => 1);
        const b = ctx.step("b", async () => 2);
        const c = ctx.step("c", async () => 3);
        return await ctx.promise.all([ctx.promise.race([a, b]), c]);
      },
    );
    const runner = new LocalDurableTestRunner({ handlerFunction: handler });
    const execution = await runner.run();

    expect(execution.getStatus()).toBe(ExecutionStatus.SUCCEEDED);
    expect(execution.getResult()).toEqual([1, 3]);
  });

  it("allows awaiting a combinator inside a child context", async () => {
    const handler = withDurableExecution(
      async (_event: unknown, ctx: DurableContext) => {
        const a = ctx.step("a", async () => 1);
        const p = ctx.promise.all([a]);
        return await ctx.runInChildContext("x", async () => await p);
      },
    );
    const runner = new LocalDurableTestRunner({ handlerFunction: handler });
    const execution = await runner.run();

    expect(execution.getStatus()).toBe(ExecutionStatus.SUCCEEDED);
    expect(execution.getResult()).toEqual([1]);
  });

  it("replays a finished race with its recorded winner under childOperationsDepth", async () => {
    let slowRuns = 0;
    const handler = withDurableExecution(
      async (_event: unknown, ctx: DurableContext) => {
        const winner = await ctx.promise.race("race", [
          ctx.step("slow", async () => {
            slowRuns++;
            await new Promise((resolve) => setTimeout(resolve, 50));
            return "slow";
          }),
          ctx.step("fast", async () => "fast"),
        ]);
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
    expect(slowRuns).toBeLessThanOrEqual(1);
  });
});
