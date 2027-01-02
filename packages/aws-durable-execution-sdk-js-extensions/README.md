# AWS Durable Execution SDK Extensions

> **Experimental.** Every API in this package is experimental. It may change or be removed in a future release, without a major version bump.

Ready-made durable operations for the [AWS Durable Execution SDK](../aws-durable-execution-sdk-js). The package has three parts:

| Subpath | Operations | Use it to |
|---|---|---|
| `compute/microvm` | `microvm`, `microvmSession` | Run jobs in [AWS Lambda MicroVMs](https://docs.aws.amazon.com/lambda/latest/dg/lambda-microvms-guide.html). Use one MicroVM for one job, or share one MicroVM across several jobs. |
| `compute/agentcore` | `agentcore`, `agentcoreSession` | Run jobs in an [Amazon Bedrock AgentCore Runtime](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/agents-tools-runtime.html) agent. Use one session for one job, or share one session across several jobs. |
| `ai` | `decider()`, `llm()` | Ask a decision model or a large language model one question in one durable step. |

All operations checkpoint their results. A replay returns the saved result without running the job or calling the model again. The function invocation can end while a job runs, so Lambda does not bill function compute during the wait.

## Install

Install the package and the AWS Durable Execution SDK:

```bash
npm install @aws/durable-execution-sdk-js @aws/durable-execution-sdk-js-extensions
```

The package needs `@aws/durable-execution-sdk-js` 2.6.0 or later. Install the optional AWS SDK client for each feature that you use:

| Feature | Optional peer dependency | AWS permissions |
|---|---|---|
| Lambda MicroVMs | `@aws-sdk/client-lambda-microvms` | Lambda MicroVM actions and `iam:PassRole`. See the [MicroVM permissions](docs/microvm.md#permissions). |
| AgentCore Runtime | `@aws-sdk/client-bedrock-agentcore` | `bedrock-agentcore:InvokeAgentRuntime` and `bedrock-agentcore:StopRuntimeSession`. See the [AgentCore permissions](docs/agentcore.md#permissions). |
| `llm()` with `bedrockTransport()` | `@aws-sdk/client-bedrock-runtime` | `bedrock:InvokeModel`, and `bedrock:ApplyGuardrail` with a guardrail. See the [AI permissions](docs/ai.md#permissions). |
| `decider()` with an AWS transport | `@aws-sdk/client-sagemaker-runtime`, `@aws-sdk/client-lambda`, or `@aws-sdk/client-bedrock-agentcore` | The permission of the transport that you use. See the [`decider()` hosts](docs/ai.md#decider). |
| `decider()` with `inlineTransport()` | `onnxruntime-node`, `tokenizers` | None. The model runs in the function. See [bundling](docs/ai.md#bundling-for-lambda). |

The code in a MicroVM or an agent runtime uses [`@aws/durable-execution-sdk-js-compute-worker`](../aws-durable-execution-sdk-js-compute-worker). Install it in that image or deployment package.

## MicroVM quick start

`microvm` launches a MicroVM, sends it one job, waits for the result, and terminates the MicroVM:

```typescript
import { withDurableExecution } from "@aws/durable-execution-sdk-js";
import { microvm } from "@aws/durable-execution-sdk-js-extensions/compute/microvm";

export const handler = withDurableExecution(
  async (event: { repo: string; commit: string }, context) => {
    const build = await microvm<{ passed: boolean }>(
      context,
      "build",
      { repo: event.repo, commit: event.commit },
      {
        imageIdentifier: process.env.MICROVM_IMAGE_ARN!,
        executionRoleArn: process.env.MICROVM_ROLE_ARN!,
        timeout: { hours: 1 },
        heartbeatTimeout: { minutes: 5 },
      },
    );
    return build.passed;
  },
);
```

The MicroVM operations also provide:

- `microvmSession`, which runs several jobs against the same files and processes.
- The `run` lifecycle hook for small inputs and HTTP delivery for larger inputs or a named route.
- Parallel jobs through `map`, `parallel`, and promise combinators.
- `autoSuspendOnIdle` and `suspendAfter`, with service-managed resume.
- Two retry tiers, heartbeat timeouts, typed errors, and operation subtypes.

The [MicroVM operations guide](docs/microvm.md) covers configuration, delivery, sessions, suspending, retries, errors, limits, permissions, and examples.

## AgentCore quick start

`agentcore` sends one job to a new session of an agent runtime, waits for the result, and stops the session:

```typescript
import { withDurableExecution } from "@aws/durable-execution-sdk-js";
import { agentcore } from "@aws/durable-execution-sdk-js-extensions/compute/agentcore";

export const handler = withDurableExecution(
  async (event: { pr: number }, context) => {
    const review = await agentcore<{ approved: boolean }>(
      context,
      "review",
      { pr: event.pr },
      {
        agentRuntimeArn: process.env.AGENT_RUNTIME_ARN!,
        qualifier: "DEFAULT",
        timeout: { hours: 1 },
        heartbeatTimeout: { minutes: 5 },
      },
    );
    return review.approved;
  },
);
```

The agent runtime runs the worker:

```typescript
import { startAgentcoreWorker } from "@aws/durable-execution-sdk-js-compute-worker/agentcore";

await startAgentcoreWorker<{ pr: number }, { approved: boolean }>({
  handler: async (input, context) => {
    context.logger.info("reviewing", { pr: input.pr });
    return { approved: true };
  },
});
```

`agentcoreSession` sends several jobs to one runtime session ID. Jobs can share memory and files while the same runtime instance serves that session. The operation stops the session after your handler returns or throws.

The [AgentCore operations guide](docs/agentcore.md) covers configuration, sessions, instance lifetime, delivery, retries, errors, limits, permissions, and examples.

## AI quick start

The `ai` subpath has two factories. Each call is one durable step:

| Factory | Operations | Model |
|---|---|---|
| `decider()` | `check` (yes or no), `classify` (one choice), `label` (every choice that applies), `score` (0 to 1) | A decision model that you deploy, such as [Strands Decider](https://github.com/strands-labs/strands-decider) |
| `llm()` | `ask` (text) | A large language model on Amazon Bedrock, or anywhere through your own `transport` |

```typescript
import { withDurableExecution } from "@aws/durable-execution-sdk-js";
import { decider, llm, sageMakerTransport } from "@aws/durable-execution-sdk-js-extensions/ai";

const decide = decider({
  transport: sageMakerTransport({ endpointName: "strands-decider-2b-qwen3-5-v1-2610" }),
});
const model = llm();

export const handler = withDurableExecution(async (ticket, context) => {
  if (await decide.check(context, "Is the customer asking for a human?", ticket.body)) {
    return { escalate: true };
  }
  const team = await decide.classify(
    context,
    "Which team?",
    ["returns", "billing"],
    ticket.body,
  );
  const summary = await model.ask(context, "Summarize in one sentence.", ticket.body);
  return { team, summary };
});
```

The decision model can run on any HTTP server, SageMaker, Lambda, AgentCore Runtime, or in the function itself through `inlineTransport({ modelDir })`. Use `fallbackTransport({ primary, fallback, minScore })` to try a local decision model first and call an external one when the local top option score is below `minScore`. `llm()` uses Amazon Bedrock by default and accepts a custom transport for any other model host.

The [AI operations guide](docs/ai.md) covers every operation, host, config option, transport, limit, error, permission, and testing approach.

## Rules for every operation

- Pass the context that the call runs in. Inside a `map` item or another child context, pass that context, not the outer function context.
- Invoke the durable function through a published version or an alias, not `$LATEST`. Every replay then uses the same code and environment.
- Keep inputs and results JSON-serializable. Keep them the same on every replay.
- Set a heartbeat timeout when the MicroVM or agent worker can stop reporting. Use at least 30 seconds for AgentCore jobs.
- Set the function timeout for the delivery call. MicroVM HTTP delivery and AgentCore request and stop calls need at least 11 seconds left in the invocation.
- Use the typed errors from the same subpath. `MicrovmError`, `AgentcoreError`, and `AiError` keep their classes on replay when the call rejects directly in the context that made it. The guides explain when an error that crosses a child context becomes `ChildContextError` or `PromiseCombinatorError`.

## Documentation and examples

| Guide | What it covers |
|---|---|
| [MicroVM operations](docs/microvm.md) | `microvm`, `microvmSession`, all config options, delivery, operation trees, subtypes, retries, errors, suspend and resume, limits, permissions, worker contract, and best practices. |
| [AgentCore operations](docs/agentcore.md) | `agentcore`, `agentcoreSession`, all config options, operation trees, subtypes, runtime sessions and instances, retries, errors, limits, permissions, and best practices. |
| [AI operations](docs/ai.md) | `decider()`, `llm()`, all config options, model hosts, custom transports, limits, errors, retries, permissions, and testing. |
| [End-to-end tests](docs/e2e.md) | The MicroVM and AI end-to-end test setups. |
| [Compute worker](../aws-durable-execution-sdk-js-compute-worker) | The code that runs in a MicroVM or an AgentCore Runtime agent. |

Examples in the [examples package](../aws-durable-execution-sdk-js-examples/src/examples):

- MicroVM: [one job](../aws-durable-execution-sdk-js-examples/src/examples/microvm/run-job/microvm-run-job.ts), [a session](../aws-durable-execution-sdk-js-examples/src/examples/microvm/session/microvm-session.ts), and [suspend after a job](../aws-durable-execution-sdk-js-examples/src/examples/microvm/session-suspend-after/microvm-session-suspend-after.ts).
- AgentCore: [one job](../aws-durable-execution-sdk-js-examples/src/examples/agentcore/run-job/agentcore-run-job.ts) and [a session](../aws-durable-execution-sdk-js-examples/src/examples/agentcore/session/agentcore-session.ts).
- AI: [a decider custom transport](../aws-durable-execution-sdk-js-examples/src/examples/ai/decider-custom-transport/decider-custom-transport.ts), [a decider fallback transport](../aws-durable-execution-sdk-js-examples/src/examples/ai/decider-fallback-transport/decider-fallback-transport.ts), and [an LLM custom transport](../aws-durable-execution-sdk-js-examples/src/examples/ai/llm-custom-transport/llm-custom-transport.ts).

Source: [`src/compute/microvm`](src/compute/microvm), [`src/compute/agentcore`](src/compute/agentcore), and [`src/ai`](src/ai). Each `types.ts` file documents the options in TSDoc.
