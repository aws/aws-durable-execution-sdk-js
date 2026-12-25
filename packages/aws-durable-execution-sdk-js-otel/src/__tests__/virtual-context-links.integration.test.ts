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
      // A virtual context reports isReplay true, as on main, so the plugin
      // exports a replay segment with a fresh span ID on each invocation.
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
