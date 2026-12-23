import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  withDurableExecution,
  NestingType,
} from "@aws/durable-execution-sdk-js";
import { LocalDurableTestRunner } from "@aws/durable-execution-sdk-js-testing";
import {
  InMemorySpanExporter,
  NodeTracerProvider,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-node";
import { createInvocationOtelPluginFactory } from "../invocation-plugin";

beforeAll(() =>
  LocalDurableTestRunner.setupTestEnvironment({ skipTime: true }),
);
afterAll(() => LocalDurableTestRunner.teardownTestEnvironment());

/** Names of exported spans with a link that targets no exported span. */
const danglingLinks = (exporter: InMemorySpanExporter): string[] => {
  const spans = exporter.getFinishedSpans();
  const exported = new Set(spans.map((span) => span.spanContext().spanId));
  return spans.flatMap((span) =>
    span.links
      .filter((link) => !exported.has(link.context.spanId))
      .map(() => span.name),
  );
};

const invocationView = (exporter: InMemorySpanExporter) =>
  createInvocationOtelPluginFactory({
    contextExtractor: () => undefined,
    tracerProviderFactory(createIdGenerator) {
      const provider = new NodeTracerProvider({
        idGenerator: createIdGenerator(),
        spanProcessors: [new SimpleSpanProcessor(exporter)],
      });
      provider.register();
      return provider;
    },
  });

describe("invocation view of a virtual child context", () => {
  it("exports every span that a link targets on the first run", async () => {
    const exporter = new InMemorySpanExporter();
    const plugin = invocationView(exporter);
    const handler = withDurableExecution(
      async (_event, ctx) => {
        const result = await ctx.map(
          "items",
          [0, 1],
          async (child, item) => child.step(`work-${item}`, async () => item),
          { nesting: NestingType.FLAT },
        );
        return result.getResults();
      },
      { plugins: [plugin] },
    );
    const runner = new LocalDurableTestRunner({ handlerFunction: handler });

    const execution = await runner.run();

    expect(execution.getResult()).toEqual([0, 1]);
    expect(exporter.getFinishedSpans().length).toBeGreaterThan(0);
    expect(danglingLinks(exporter)).toEqual([]);
  });

  it("exports every span that a link targets when a virtual context resumes", async () => {
    const exporter = new InMemorySpanExporter();
    const handler = withDurableExecution(
      async (_event, ctx) => {
        const result = await ctx.map(
          "items",
          [0, 1],
          async (child, item) => {
            await child.step(`before-${item}`, async () => item);
            await child.wait(`hold-${item}`, { seconds: 1 });
            return child.step(`after-${item}`, async () => item);
          },
          { nesting: NestingType.FLAT },
        );
        return result.getResults();
      },
      { plugins: [invocationView(exporter)] },
    );
    const runner = new LocalDurableTestRunner({ handlerFunction: handler });

    const execution = await runner.run();

    expect(execution.getResult()).toEqual([0, 1]);
    expect(execution.getInvocations().length).toBeGreaterThan(1);
    expect(danglingLinks(exporter)).toEqual([]);
  });

  it.each([1, 0])(
    "does not reuse a span ID for a FLAT item that ran no operation (item %i waits)",
    async (waitingItem) => {
      const exporter = new InMemorySpanExporter();
      const handler = withDurableExecution(
        async (_event, ctx) => {
          const result = await ctx.map(
            "items",
            [0, 1],
            async (child, item) => {
              if (item === waitingItem) {
                await child.wait(`hold-${item}`, { seconds: 1 });
              }
              return item;
            },
            { nesting: NestingType.FLAT },
          );
          return result.getResults();
        },
        { plugins: [invocationView(exporter)] },
      );
      const runner = new LocalDurableTestRunner({ handlerFunction: handler });

      const execution = await runner.run();

      expect(execution.getResult()).toEqual([0, 1]);
      expect(execution.getInvocations().length).toBeGreaterThan(1);
      // Only operation spans: the synthetic execution root is exported by each
      // invocation with the same ID by design.
      const spanIds = exporter
        .getFinishedSpans()
        .filter((span) => span.attributes["durable.operation.id"] !== undefined)
        .map((span) => span.spanContext().spanId);
      expect(spanIds.length).toBeGreaterThan(0);
      expect(new Set(spanIds).size).toBe(spanIds.length);
    },
  );
});
