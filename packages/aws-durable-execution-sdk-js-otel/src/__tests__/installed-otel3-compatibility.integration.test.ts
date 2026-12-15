import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { realpathSync } from "node:fs";
import {
  InstalledCoreFixture,
  otel3InvocationFixture,
} from "./helpers/installed-core-fixture";

const header =
  "Root=1-5759e988-bd862e3fe1be46a994272793;Parent=53995c3f42cd8ad8;Sampled=1";

describe("installed OpenTelemetry 3 consumer", () => {
  let fixture: InstalledCoreFixture;
  beforeAll(() => {
    fixture = new InstalledCoreFixture("current", { otel3: true });
  }, 60000);
  afterAll(() => fixture?.cleanup());

  it("has a peer tree with no conflicts", () => {
    expect(fixture.otelPeerConflicts()).toEqual([]);
  });

  it("type-checks a consumer that uses the sdk-trace provider", () => {
    const result = fixture.typecheckConsumer(`
      import { withDurableExecution } from '@aws/durable-execution-sdk-js';
      import { createExecutionOtelPluginFactory } from '@aws/durable-execution-sdk-js-otel';
      import { TracerProvider } from '@opentelemetry/sdk-trace';
      withDurableExecution(async () => 'ok', {
        plugins: [createExecutionOtelPluginFactory({
          tracerProviderFactory: (createIdGenerator) =>
            new TracerProvider({ idGenerator: createIdGenerator() }),
        })],
      });
    `);
    expect(result.output).toBe("");
    expect(result.status).toBe(0);
  }, 60000);

  it.each(["factory", "global"])(
    "records durable spans on OpenTelemetry 3 with a %s provider",
    (mode) => {
      const result = fixture.run<{
        status: string;
        names: string[];
        traceIds: string[];
        corePath: string;
        sdkTracePath: string;
      }>(
        `${otel3InvocationFixture}
(async()=>{
 const exporter=new InMemorySpanExporter();
 const make=idGenerator=>new TracerProvider({idGenerator,sampler:new AlwaysOnSampler(),spanProcessors:[new SimpleSpanProcessor({exporter})]});
 let provider;
 const config=${mode === "factory" ? "{tracerProviderFactory:ids=>provider=make(ids())}" : "{}"};
 ${mode === "global" ? "provider=make();require('@opentelemetry/api').trace.setGlobalTracerProvider(provider);" : ""}
 const plugin=otel.createExecutionOtelPluginFactory(config);
 const result=await core.withDurableExecution(async()=> 'ok',{plugins:[plugin]})(event,lambdaContext);
 const spans=exporter.getFinishedSpans();
 const output={status:result.Status,names:spans.map(s=>s.name).sort(),traceIds:spans.map(s=>s.spanContext().traceId),corePath:require.resolve('@opentelemetry/core'),sdkTracePath:require.resolve('@opentelemetry/sdk-trace')};
 await provider.shutdown(); process.stdout.write(JSON.stringify(output));
})().catch(e=>{console.error(e);process.exitCode=1;});`,
        { _X_AMZN_TRACE_ID: header },
      );
      expect(realpathSync(result.corePath)).toContain(
        "otel-3-compatibility-fixtures",
      );
      expect(realpathSync(result.sdkTracePath)).toContain(
        "otel-3-compatibility-fixtures",
      );
      expect(result.status).toBe("SUCCEEDED");
      expect(result.names).toEqual(["Invocation", "Workflow"]);
      expect(new Set(result.traceIds)).toEqual(
        new Set(["5759e988bd862e3fe1be46a994272793"]),
      );
    },
  );
});
