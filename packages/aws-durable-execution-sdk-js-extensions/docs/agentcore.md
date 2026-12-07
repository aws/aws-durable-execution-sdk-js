# AgentCore operations reference

> **Experimental.** Every API in this subpath is experimental. It may change or be removed in a future release, without a major version bump.

`agentcore` and `agentcoreSession` run jobs in an [Amazon Bedrock AgentCore Runtime](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/agents-tools-runtime.html) agent. You deploy the agent runtime outside the durable function. The agent runs [`@aws/durable-execution-sdk-js-compute-worker/agentcore`](../../aws-durable-execution-sdk-js-compute-worker/README.md#run-a-job-in-agentcore-runtime), which accepts each job and reports its result through a durable callback.

For a quick start, see the [AgentCore section of the package README](../README.md#agentcore-quick-start).

## Which operation to use

| Operation | Runtime sessions | Use it when |
|---|---|---|
| `agentcore` | One new session for the call. The operation stops it after the job. | One job needs its own session. |
| `agentcoreSession` | One session for the handler. Each `session.invoke` sends a job to it. The operation stops it after the handler returns or throws. | Several jobs must share the session's memory and files, or you need to choose when to stop the session. |

Both operations checkpoint their results. The function invocation ends while the agent works, so Lambda does not bill function compute during the wait.

Install the optional AWS SDK client:

```bash
npm install @aws-sdk/client-bedrock-agentcore
```

## `agentcore`: run one job in a new session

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

The first argument is the context that the call runs in. Inside a `map` item or another child context, pass that context.

The agent runtime runs this worker:

```typescript
import { startAgentcoreWorker } from "@aws/durable-execution-sdk-js-compute-worker/agentcore";

await startAgentcoreWorker<{ pr: number }, { approved: boolean }>({
  handler: async (input, context) => {
    context.logger.info("reviewing", { pr: input.pr });
    return { approved: true };
  },
});
```

The worker answers `{"accepted": true}` and runs the handler in the background. It sends heartbeats while the handler runs, then completes the durable callback with the result or the error.

### What `agentcore` does

The operation creates its durable operations in one child context:

```text
review                  Context (Agentcore)
├── review.session      Step (AgentcoreSessionId): generates and checkpoints a UUID
├── review.callback     Callback (AgentcoreCallback): waits for the job result
├── review.request      Step (AgentcoreRequest): calls InvokeAgentRuntime
└── review.stop         Step (AgentcoreStop): calls StopRuntimeSession
```

1. `review.session` generates the runtime session ID. Every retry and replay uses the same ID.
2. `review.callback` creates the callback and its timeout. The job document carries the callback ID and the heartbeat timeout.
3. `review.request` sends the job document with `InvokeAgentRuntime`. The agent must answer `{"accepted": true}` at once.
4. The child context waits for the callback. The Lambda invocation ends while it waits.
5. `review.stop` calls `StopRuntimeSession` after success, failure, and timeout, and after a failed request. A stop failure is logged and does not replace the job outcome.

The operation sends one job per session. A later job cannot accidentally reach a replacement instance of that session.

### `AgentcoreConfig`

| Option | Required | Default | Meaning |
|---|---|---|---|
| `agentRuntimeArn` | Yes | None | ARN of the agent runtime. The operation sends API calls to the Region in this ARN. |
| `qualifier` | No | The runtime's default endpoint | Endpoint name or version, such as `DEFAULT`. The operation passes it to both API calls. |
| `timeout` | Yes | None | Maximum time to wait for the job result. It must be at least 1 second. It must fit the runtime's `maxLifetime`. |
| `heartbeatTimeout` | No | No heartbeat timeout | Maximum time between heartbeats. It must be at least 1 second. Use 30 seconds or more. |
| `retryStrategy` | No | `defaultMicrovmRetryStrategy` | Retry strategy for the request and stop steps. The default allows 5 attempts. |
| `client` | No | One `BedrockAgentCoreClient` per runtime Region | Client for the AgentCore data plane API. Pass one to set a Region or a test fake. |

The operation also reads `AWS_REGION`. It puts the function's Region in the job document so the agent can call the callback APIs there. A call without `AWS_REGION` fails with a `TypeError` before any durable operation starts.

### Delivery and retries

The request and stop steps use the same two-tier retry model as the MicroVM operations:

1. The AWS SDK client retries short service failures inside one step attempt.
2. When those retries give up, the step retry strategy retries the step in a later invocation.

The default strategy allows 5 attempts. It retries throttling, server-side, state-conflict, connection, and timeout errors, and any error that the AWS SDK marks as retryable. `retryStrategy` replaces it. To use the default explicitly, import `defaultMicrovmRetryStrategy` from `@aws/durable-execution-sdk-js-extensions/compute/microvm`.

Both API calls stop 10 seconds before the Lambda invocation times out. A later attempt runs in a new invocation. Each call needs at least 11 seconds left in the invocation when its step starts. Earlier work in the same invocation uses part of the function timeout. So set the function timeout to 11 seconds plus the time of the work before the request and stop steps. With less time left, the step makes no call and fails with a retryable `TimeoutError`.

`InvokeAgentRuntime` has no idempotency token. A retried request step can deliver the same job again. The worker remembers the last 1,000 callback IDs in its process, so it does not run a repeated job. It forgets the oldest ID when a newer job arrives after that. A new process does not know any earlier IDs. So a repeated delivery can run the job again after at least 1,000 newer jobs, or after the worker or runtime instance is replaced. So make job side effects safe to repeat.

The agent must answer `{"accepted": true}` at once and run the job in the background. Any other answer fails delivery without a retry. The error includes at most 256 characters of the answer.

### Heartbeat and instance lifetime

The job timeout covers the whole wait for the result. The heartbeat timeout ends the job earlier when the worker stops reporting. The first heartbeat period starts before delivery, so it must cover request retries and a cold session start. A cold start took 1.4 to 3.1 seconds in a live test. Use 30 seconds or more.

Three AgentCore settings affect an operation:

- **Agent runtime:** the deployed agent. Its settings include the idle timeout (`idleRuntimeSessionTimeout`) and `maxLifetime`.
- **Session:** the work under one runtime session ID. It stays valid until the durable function stops it or the agent runtime is deleted.
- **Instance:** the microVM that runs a session at one time. The idle timeout and `maxLifetime` end the instance, not the session.

The next request with the same session ID after an instance ends gets a new instance. The new instance has no memory or files from the old one. For `agentcore`, this cannot affect a later job because the operation uses one session for one job. The worker reports `HealthyBusy` while the job runs, so the idle timeout does not end a running job. A job that runs when its instance reaches `maxLifetime` fails at its heartbeat timeout or its job timeout.

`maxLifetime` is at most 8 hours for a microVM runtime and up to 14 days for a runtime on Instances. The operation cannot read it. It checks only that `timeout` is at least 1 second. Set `timeout` to fit the runtime's configured `maxLifetime`.

## `agentcoreSession`: run several jobs in one session

`agentcoreSession` creates one runtime session ID and calls your handler. The handler sends jobs with `session.invoke`. Every job goes to the same session. The operation stops the session when the handler returns or throws, and returns the handler's value.

```typescript
import { withDurableExecution } from "@aws/durable-execution-sdk-js";
import { agentcoreSession } from "@aws/durable-execution-sdk-js-extensions/compute/agentcore";

export const handler = withDurableExecution(
  async (event: { repo: string }, context) =>
    agentcoreSession(
      context,
      "pipeline",
      { agentRuntimeArn: process.env.AGENT_RUNTIME_ARN!, qualifier: "DEFAULT" },
      async (session, ctx) => {
        const build = await session.invoke<{ image: string }>(
          ctx,
          "build",
          { repo: event.repo },
          { timeout: { minutes: 15 }, heartbeatTimeout: { seconds: 30 } },
        );
        await ctx.wait({ minutes: 5 });
        const tests = await session.invoke(
          ctx,
          "test",
          { build },
          { timeout: { minutes: 10 }, heartbeatTimeout: { seconds: 30 } },
        );
        return { build, tests, sessionId: session.runtimeSessionId };
      },
    ),
);
```

The session has no timeout of its own. Each job has its own `timeout` and `heartbeatTimeout`. The handler's return value is checkpointed, so it must be JSON-serializable.

Pass `session.invoke` the context that the call runs in: the handler's `ctx`, or a nested context such as a `map` item's context. A durable operation created in a parent context from inside a child context fails the execution.

### `AgentcoreSessionConfig` and `AgentcoreInvokeOptions`

`agentcoreSession` takes `AgentcoreSessionConfig`:

| Option | Required | Default | Meaning |
|---|---|---|---|
| `agentRuntimeArn` | Yes | None | ARN of the agent runtime. |
| `qualifier` | No | The runtime's default endpoint | Endpoint name or version. |
| `retryStrategy` | No | `defaultMicrovmRetryStrategy` | Retry strategy for job request steps and the stop step. |
| `client` | No | One client per runtime Region | Client for the AgentCore data plane API. |

Each `session.invoke(context, name, input, options)` takes `AgentcoreInvokeOptions`:

| Option | Required | Default | Meaning |
|---|---|---|---|
| `timeout` | Yes | None | Maximum time to wait for this job's result. It must be at least 1 second. |
| `heartbeatTimeout` | No | No heartbeat timeout | Maximum time between heartbeats for this job. It must be at least 1 second. Use 30 seconds or more. |

The session handle also exposes `runtimeSessionId`, the ID that all of its jobs use.

### What `agentcoreSession` does

```text
pipeline                  Context (AgentcoreSession)
├── pipeline.session      Step (AgentcoreSessionId): generates and checkpoints a UUID
├── build                 Context (AgentcoreSessionJob)
│   ├── build.callback    Callback (AgentcoreCallback)
│   └── build.request     Step (AgentcoreRequest): InvokeAgentRuntime
├── approval              WaitForCallback, when the handler creates one
├── test                  Context (AgentcoreSessionJob)
│   ├── test.callback     Callback (AgentcoreCallback)
│   └── test.request      Step (AgentcoreRequest): InvokeAgentRuntime
└── pipeline.stop         Step (AgentcoreStop): StopRuntimeSession
```

`session.invoke` creates the same callback and request shape as `agentcore`, without a session ID step and a stop step. The session owns those operations. A stop failure is logged and does not replace the handler's outcome.

The handler can catch a failed `session.invoke` and send another job to the same session. An error that leaves the handler ends the session:

- An AgentCore error raised by the handler itself, such as from `session.invoke` called with the handler's context, keeps its class.
- An AgentCore error that crosses a child context created by the handler, such as a `map` item, reaches the caller as `ChildContextError`. It keeps its message but not its class.
- Any other error keeps its SDK error type or is wrapped in `ChildContextError`.

### State between jobs

Jobs with the same runtime session ID reach the same instance while that instance lives. They can share memory and files, such as a module-level cache. This state ends when the instance ends:

- The runtime's idle timeout passes while no job runs.
- The runtime's `maxLifetime` ends.
- The durable function stops the session.
- The agent runtime is deleted.

The next job with the same session ID then gets a new instance without the earlier memory or files. Set the runtime's idle timeout longer than every wait between jobs. The durable function cannot change the runtime's idle timeout.

Parallel `session.invoke` calls reach the same instance at the same time. The worker starts each job as it arrives. Keep shared state safe for parallel jobs, or send jobs one at a time.

## Operation subtypes

`AgentcoreOperationSubType` records the operation kind in execution history:

| Value | Operation |
|---|---|
| `Agentcore` | Child context of `agentcore`. |
| `AgentcoreSession` | Child context of `agentcoreSession`. |
| `AgentcoreSessionJob` | Child context of one `session.invoke`. |
| `AgentcoreSessionId` | Step that generates and checkpoints the runtime session ID. |
| `AgentcoreCallback` | Callback that waits for a job result. |
| `AgentcoreRequest` | Step that calls `InvokeAgentRuntime`. |
| `AgentcoreStop` | Step that calls `StopRuntimeSession`. |

Replay compares each subtype with the checkpoint. These values are fixed.

## Errors

Every AgentCore job failure is an `AgentcoreError`, which extends `ComputeError`. Catch `ComputeError` for any compute type, `AgentcoreError` for every AgentCore failure, or a subclass for one kind.

```text
DurableOperationError            (core SDK)
└── ComputeError                  (any compute type)
    └── AgentcoreError
        ├── AgentcoreDeliveryError
        ├── AgentcoreJobFailedError
        └── AgentcoreTimeoutError
```

| Error | When |
|---|---|
| `AgentcoreDeliveryError` | `InvokeAgentRuntime` failed after all retries, or the agent did not answer `{"accepted": true}`. |
| `AgentcoreJobFailedError` | The agent reported a failure through `SendDurableExecutionCallbackFailure`. The message includes the job's error type when that type is not `Error`. |
| `AgentcoreTimeoutError` | No result arrived within `timeout`, or no heartbeat arrived within `heartbeatTimeout`. A job whose instance stopped during the job can end this way. |

```typescript
import {
  AgentcoreError,
  AgentcoreJobFailedError,
  AgentcoreTimeoutError,
  agentcore,
} from "@aws/durable-execution-sdk-js-extensions/compute/agentcore";

try {
  await agentcore(context, "review", input, config);
} catch (error) {
  if (error instanceof AgentcoreJobFailedError) {
    // The handler in the agent failed.
  } else if (error instanceof AgentcoreTimeoutError) {
    // The job or its heartbeat timed out.
  } else if (error instanceof AgentcoreError) {
    // Delivery failed.
  }
}
```

The error classes are restored from checkpoints on replay. For `agentcore`, an empty name, a missing or non-string runtime ARN, an invalid timeout or heartbeat timeout, or an input that cannot be encoded throws before any durable operation starts. The operation does not check the ARN format. A malformed ARN fails later, in the request step. For `agentcoreSession`, only the name and the type of the runtime ARN are checked before the session starts. Each `session.invoke` checks its own timeout, heartbeat timeout, input, and `AWS_REGION`, and rejects inside the handler.

## Inputs, results, and limits

- Job input must be JSON-serializable and the same on every replay. The operation encodes it once per call.
- The JSON form of a job input can have at most `MAX_AGENTCORE_JOB_INPUT_BYTES` UTF-8 bytes: 6,283,264 bytes, 6 MiB minus 8 KiB. Pass larger data by reference, for example as an S3 key.
- When the input encodes to no value, such as `undefined`, the job document has no `input` field.
- `timeout` and `heartbeatTimeout` must be at least 1 second.
- `timeout` must fit the agent runtime's `maxLifetime`.
- The agent's result must be JSON-serializable and fit the durable callback checkpoint limit.
- The session handler's return value must be JSON-serializable and fit the child context checkpoint limit.
- At least 11 seconds must be left in the invocation when each request or stop step starts.
- The worker accepts a job only when its document matches the AgentCore worker contract. See the [compute worker documentation](../../aws-durable-execution-sdk-js-compute-worker/README.md#run-a-job-in-agentcore-runtime).

## Permissions

The durable function's execution role needs:

- `bedrock-agentcore:InvokeAgentRuntime`
- `bedrock-agentcore:StopRuntimeSession`

Grant both actions on the agent runtime ARN and on `<runtime ARN>/runtime-endpoint/*`. Without the endpoint resource, the service denies the call on `<runtime ARN>/runtime-endpoint/DEFAULT`.

The agent runtime's execution role needs these actions on the durable function ARN (`arn:aws:lambda:<region>:<account>:function:<name>:*`):

- `lambda:SendDurableExecutionCallbackSuccess`
- `lambda:SendDurableExecutionCallbackFailure`
- `lambda:SendDurableExecutionCallbackHeartbeat`

A missing `StopRuntimeSession` permission does not fail the operation. The operation logs an error, and the session's instance ends at the runtime's idle timeout or `maxLifetime`. Alarm on this log line when prompt termination matters.

## Best practices

1. Set `heartbeatTimeout` on every job. Use at least 30 seconds so it covers request retries and a cold session start.
2. Leave at least 11 seconds in the invocation when each request or stop step starts. Set the function timeout to 11 seconds plus the time of the work before those steps.
3. Set each job's `timeout` within the runtime's `maxLifetime`.
4. Invoke the durable function through a published version or an alias, not `$LATEST`. Every replay then uses the same code and environment.
5. Keep job input and handler results JSON-serializable and the same on every replay.
6. Make job side effects safe to repeat. `InvokeAgentRuntime` has no idempotency token, and a replacement worker process does not know earlier callback IDs.
7. For `agentcoreSession`, set the runtime's idle timeout longer than every wait between jobs. Otherwise the next job gets a new instance without the earlier state.
8. Keep shared state safe for parallel jobs, or send jobs one at a time.
9. Pass the context that each call runs in, not an outer context.
10. Keep the default retry strategy unless you need another policy. Grant `StopRuntimeSession` and monitor its failure log line.
11. Make sure the logger does not throw. The worker uses it to report job and callback failures.

## Examples

- [Run one job](../../aws-durable-execution-sdk-js-examples/src/examples/agentcore/run-job/agentcore-run-job.ts): `agentcore` with a timeout and heartbeat timeout.
- [Run several jobs in one session](../../aws-durable-execution-sdk-js-examples/src/examples/agentcore/session/agentcore-session.ts): `agentcoreSession`, two `session.invoke` calls, and a durable wait.
- [AgentCore worker](../../aws-durable-execution-sdk-js-compute-worker/README.md#run-a-job-in-agentcore-runtime): the HTTP contract, health checks, duplicate callback IDs, state, and handler rules.

Source: [`src/compute/agentcore`](../src/compute/agentcore), with option documentation in [`types.ts`](../src/compute/agentcore/types.ts).
