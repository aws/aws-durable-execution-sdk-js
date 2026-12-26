# MicroVM operations reference

> **Experimental.** Every API in this subpath is experimental. It may change or be removed in a future release, without a major version bump.

Detailed behavior of `microvm` and `microvmSession` from `@aws/durable-execution-sdk-js-extensions/compute/microvm`. For a quick start, see the [package README](../README.md).

## `microvm`: run a job in an AWS Lambda MicroVM

`microvm` launches a new [Lambda MicroVM](https://docs.aws.amazon.com/lambda/latest/dg/lambda-microvms-guide.html), delivers the job to it, waits for the job result, and terminates the MicroVM. The function invocation ends while the MicroVM works, so no Lambda compute is billed during the wait.

```typescript
import { withDurableExecution } from "@aws/durable-execution-sdk-js";
import { microvm } from "@aws/durable-execution-sdk-js-extensions/compute/microvm";

export const handler = withDurableExecution(async (event, context) =>
  microvm<{ passed: boolean }>(
    context,
    "build",
    { repo: event.repo, commit: event.commit },
    {
      imageIdentifier: process.env.MICROVM_IMAGE_ARN!,
      executionRoleArn: process.env.MICROVM_ROLE_ARN!,
      timeout: { hours: 1 },
      heartbeatTimeout: { minutes: 5 },
    },
  ),
);
```

The first argument is the context that the call runs in. Inside a child context or a `map` item, pass that context, so the operation's steps belong to it.

### Which operation to use

- One job: use `microvm`.
- Several jobs that share one MicroVM's files and processes: use `microvmSession` (below).

### Configuration

The calls have these shapes:

```typescript
microvm<TOutput, TInput>(context, name, input, config: MicrovmConfig);
microvmSession<TOutput>(context, name, config: MicrovmSessionConfig, handler);
vm.invoke<TOutput, TInput>(context, name, input, options: MicrovmInvokeOptions);
```

#### Shared options

`MicrovmBaseConfig` is the common part of `MicrovmConfig` and `MicrovmSessionConfig`:

| Option | Required | Default | Meaning |
|---|---|---|---|
| `imageIdentifier` | Yes | None | ARN or ID of the MicroVM image. The image must enable the `run` and `ready` hooks. |
| `imageVersion` | No | The latest active version | Image version to run. |
| `executionRoleArn` | Yes | None | IAM role that the MicroVM assumes. It must be able to complete durable callbacks. |
| `ingressNetworkConnectors` | No | `NO_INGRESS` for `run` hook delivery, `ALL_INGRESS` for HTTP delivery and sessions | Ingress network connector ARNs. Custom connectors must allow ingress for every job that can use HTTP delivery. |
| `egressNetworkConnectors` | No | `INTERNET_EGRESS` | Egress network connector ARNs. The MicroVM needs a route to the Lambda callback APIs. |
| `logging` | No | The service default | MicroVM logging configuration. |
| `retryStrategy` | No | `defaultMicrovmRetryStrategy` | Retry strategy for launch, request, and terminate steps. The default allows 5 attempts. |
| `client` | No | One `LambdaMicrovmsClient` per Region | Client for the Lambda MicroVMs API. The Region comes from the durable execution ARN. |
| `fetch` | No | The global `fetch` | Fetch implementation for HTTP delivery. A custom implementation must honor `init.redirect`. |

#### `MicrovmConfig`

`microvm` takes the shared options plus:

| Option | Required | Default | Meaning |
|---|---|---|---|
| `timeout` | Yes | None | Maximum time to wait for the result, from 1 second to 8 hours. |
| `heartbeatTimeout` | No | No heartbeat timeout | Maximum time between heartbeats. The first period starts before launch, so it must cover launch, retries, and boot. At least 1 second; a shorter or non-finite value throws `RangeError`. |
| `request` | No | Automatic delivery | HTTP delivery settings. The operation selects `run` hook or HTTP delivery from the input size and `request.path`. |

`request` is a `MicrovmRequestConfig`:

| Option | Default | Meaning |
|---|---|---|
| `path` | `DEFAULT_MICROVM_JOB_PATH` | Route path. Setting it selects HTTP delivery for every input size. The path must start with `/` and contain no query or fragment. |
| `port` | `8080` | Port of the route in the MicroVM. For `microvm`, it applies only to HTTP delivery. |
| `retryWindow` | 60 seconds | How long the request step retries inside one attempt, from 1 second to 10 minutes. |

#### `MicrovmSessionConfig`

`microvmSession` takes the shared options plus:

| Option | Required | Default | Meaning |
|---|---|---|---|
| `timeout` | Yes | None | Lifetime of the session's MicroVM, from 1 second to 8 hours. It does not limit the handler or its jobs. The service ends the MicroVM at this timeout plus 5 minutes, capped at 8 hours. |
| `idlePolicy` | No | Not set | Service idle policy. A session that suspends needs all three fields and `autoResumeEnabled: true`. |
| `autoSuspendOnIdle` | No | `false` | Whether the worker suspends the MicroVM after no job has run for `autoSuspendIdleTime`. |
| `autoSuspendIdleTime` | No | 60 seconds, or the session `timeout` when shorter | Idle time before the worker suspends. It must be at least 10 seconds and at most the session `timeout`. Set it only when `autoSuspendOnIdle` is `true`. |

#### `MicrovmInvokeOptions`

Each `vm.invoke` takes the `MicrovmRequestConfig` options plus:

| Option | Required | Default | Meaning |
|---|---|---|---|
| `timeout` | Yes | None | Maximum time to wait for this job, at most 8 hours. It starts before delivery and includes a resume. |
| `heartbeatTimeout` | No | No heartbeat timeout | Maximum time between heartbeats for this job. Set it on every job. At least 1 second; a shorter or non-finite value throws `RangeError`. |
| `suspendAfter` | No | `false` | Whether the durable function suspends the MicroVM after this job's result arrives. Use it only on the job before a long wait. |

### Examples

- [Run one job](../../aws-durable-execution-sdk-js-examples/src/examples/microvm/run-job/microvm-run-job.ts).
- [Run several jobs in one session](../../aws-durable-execution-sdk-js-examples/src/examples/microvm/session/microvm-session.ts).
- [Suspend after one job and resume for a later job](../../aws-durable-execution-sdk-js-examples/src/examples/microvm/session-suspend-after/microvm-session-suspend-after.ts).

### How the job reaches the MicroVM

The operation picks the delivery from the input size and the config:

1. A `microvm` job goes in the `RunMicrovm` request when its `run` hook payload fits in 4,096 Unicode code points and its config sets no `request.path`. The payload holds the input, the callback ID, and a few other fields. The service counts code points, not bytes. So a CJK character counts once, like an ASCII character. An emoji counts once for each of its code points. Lambda passes the payload to the `run` lifecycle hook. The MicroVM gets the `NO_INGRESS` connector, so nothing can reach it.
2. Every other job goes over HTTP:
   - A `microvm` job whose `run` hook payload is over 4,096 code points.
   - A `microvm` job whose config sets `request.path`, whatever its size.
   - Every `microvmSession` job.

   The launch request carries no job, and a request step POSTs the job to the MicroVM after it starts. The worker package accepts a job body of at most 6 MiB. The MicroVM gets an ingress connector, and every request uses a short-lived auth token that the operation creates.

The worker package runs its `handler` for both deliveries. So the code in the MicroVM does not change with the input size.

The HTTP delivery waits inside the Lambda invocation until the MicroVM endpoint accepts the job, usually one to two seconds. The `run` hook delivery adds no Lambda time for the boot.

An application that already serves HTTP routes can receive every job on its own route:

```typescript
await microvm(context, "build", input, {
  ...config,
  request: { path: "/clone-build" },
});
```

The route must answer with a 2xx status at once and run the job in the background.

The operation sends `path` as written, and the worker matches the raw request path. So use the same string in the config and in the route. The path must be an RFC 3986 path that starts with `/`, without a query, a fragment, or a `.` or `..` segment. `fetch` resolves a dot segment before it sends the request, also when the dot is written as `%2e`. Percent-encode any other character, for example a space as `%20`. The operation throws a `TypeError` for any other path, before any durable operation starts.

### What it does

The operation runs its durable operations inside one child context named after the first argument:

1. `<name>.callback` creates a durable callback. The service generates the callback ID, and the SDK checkpoints it. So the ID is unique to this call and stays the same on replay.
2. `<name>.launch` calls `RunMicrovm`. The client token is the SHA-256 hex digest of the callback ID. So a retried or replayed launch returns the same MicroVM instead of starting a second one. With `run` hook delivery, the launch request contains the job.
3. With HTTP delivery, `<name>.request` creates an auth token and POSTs the job.
4. The child context waits for the MicroVM to complete the callback.
5. `<name>.terminate` calls `TerminateMicrovm`. It runs after success, failure, and timeout alike.

A terminate failure does not fail the operation. The job result is already recorded at that point. So the operation logs an error instead of throwing. The MicroVM then keeps running, and is billed, until the platform ends it at `maximumDurationInSeconds`, the operation timeout plus 5 minutes, at most 8 hours. For example, a job with an 8-hour timeout that finishes in 5 minutes leaves its MicroVM running for almost 8 more hours.

The terminate step runs only when the operation sees the job's outcome. In these cases it never does, and the MicroVM also runs until its maximum duration:

- A `map` or `parallel` completes early, for example with `minSuccessful`, while an item still waits for its MicroVM. The SDK never runs that item again.
  An item that still sends its job over HTTP stops: the request step ends its in-flight request and its retries, so the invocation can suspend.
- The execution fails, times out, or is stopped while the operation waits.
- A launch attempt that timed out or lost its connection can still have created a MicroVM. When the launch step still fails, the operation never learns that MicroVM's ID. So it cannot terminate that MicroVM.

### Subtypes

Each durable operation records a subtype, exported as `MicrovmOperationSubType`. Execution history and plugins can filter on it without parsing operation names.

| Operation | Type | Subtype |
|---|---|---|
| `<name>` of `microvm` | Context | `Microvm` |
| `<name>` of `microvmSession` | Context | `MicrovmSession` |
| `<jobName>` of `vm.invoke` | Context | `MicrovmSessionJob` |
| `<name>.session` | Step | `MicrovmSessionId` |
| `<name>.launch` | Step | `MicrovmLaunch` |
| `<name>.request`, `<jobName>.request` | Step | `MicrovmRequest` |
| `<name>.terminate` | Step | `MicrovmTerminate` |
| `<name>.callback`, `<jobName>.callback` | Callback | `MicrovmCallback` |

Replay compares each subtype with the checkpoint. So these values are fixed: a changed value would fail executions in flight.

### Retries in two tiers

A step retry costs one durable operation and one more Lambda invocation. Most failures here are short, so the steps retry in two tiers:

1. **Inside one step attempt.** The AWS SDK client retries throttling and server errors of `RunMicrovm`, `CreateMicrovmAuthToken`, and `TerminateMicrovm`. The request step retries the POST itself: connection errors, 429, and 5xx with a backoff from 250 ms to 4 s, and one 401 or 403 with a new auth token. The endpoint answers this way until the MicroVM's `run` hook returns. This tier ends after `request.retryWindow` (60 seconds by default, between 1 second and 10 minutes), or 10 seconds before the invocation times out.
2. **The step retry strategy.** When the first tier gives up, the step retries after a longer backoff, outside the invocation. `retryStrategy` replaces the default, which allows 5 attempts. The default retries throttling, server errors, state conflicts, connection failures, and timeouts. It does not retry `ValidationException`, `AccessDeniedException`, `ResourceNotFoundException`, `ServiceQuotaExceededException`, or `InsufficientCapacityException`, because a later attempt fails the same way.

A route that answers another 4xx status fails the operation without a retry. So does a redirect, 3xx. The operation does not follow redirects. The server sets the `Location` header. A query in the `Location` can hold a secret, for example a presigned signature. The error message is checkpointed. So the message names the path, and the status of a 3xx answer. It omits the `Location`, and the URL that a followed redirect reached. Set the path that the route serves, for example with its trailing slash. A custom `fetch` must honor `init.redirect`.

### Errors

Every MicroVM failure is a `MicrovmError`, and every `MicrovmError` is a `ComputeError`. Catch `ComputeError` for a failure of any compute type, `MicrovmError` for every MicroVM failure, or a subclass for one kind:

```
DurableOperationError            (core SDK)
└── ComputeError                 (any compute type)
    └── MicrovmError
        ├── MicrovmLaunchError
        ├── MicrovmDeliveryError
        │   ├── MicrovmNotRunningError
        │   ├── MicrovmRequestRejectedError       (request step only)
        │   ├── MicrovmRequestUnauthorizedError   (request step only)
        │   └── MicrovmEndpointUnavailableError   (request step only)
        ├── MicrovmJobFailedError
        └── MicrovmTimeoutError
```

The three errors marked "request step only" are thrown inside the request step, so only a step `retryStrategy` sees them. When the step fails, the operation reports `MicrovmDeliveryError` or `MicrovmNotRunningError`. The name of the step's error is in the checkpointed step error type and in the message.

| Error | When |
|---|---|
| `MicrovmLaunchError` | `RunMicrovm` failed after all retries. A MicroVM can still run the job. The list below the table says when. |
| `MicrovmDeliveryError` | HTTP delivery failed after all retries, or the route answered a 4xx status such as 404, or a redirect, or GetMicrovm was denied (the message names the permission). A job after a suspend fails this way when the session sets no `idlePolicy` with `autoResumeEnabled: true`. |
| `MicrovmNotRunningError` | A `MicrovmDeliveryError`: the MicroVM is terminating, terminated, or removed. It is not retried. Any job over HTTP, from `microvm` or a session, reports it after an HTTP 502 with `x-aws-proxy-error: MICROVM_CONNECT_FAILED` or a request without an answer: the request step then calls GetMicrovm after each such answer, at most once per 2 seconds. The endpoint of a terminated MicroVM answers that 502, measured in us-east-1. The message names the state, the `stateReason`, and the GetMicrovm request ID. Any job over HTTP also reports it when `CreateMicrovmAuthToken` reports the MicroVM removed. A job in the `run` hook has no request step, so a MicroVM that ends before the job runs fails it with `MicrovmTimeoutError`. See [Suspending the MicroVM between jobs](#suspending-the-microvm-between-jobs) and [Suspending after a job](#suspending-after-a-job). |
| `MicrovmJobFailedError` | The job handler in the MicroVM failed. The message includes the job's error type when that type is not `Error`, and `errorData` is the data that the MicroVM reported. |
| `MicrovmTimeoutError` | No result arrived within `timeout`, or no heartbeat within `heartbeatTimeout`. A MicroVM that crashed ends this way. |

After `MicrovmLaunchError`, the delivery decides whether a MicroVM runs the job:

1. With `run` hook delivery, the launch request holds the job. A launch attempt that timed out or lost its connection can still have created a MicroVM. That MicroVM then runs the job. So running the job again after this error can run it twice.
2. With HTTP delivery, the launch request holds no job. The request step starts only after a launch succeeds. So when you invoke through a version or an alias, no MicroVM runs the job.

A failed AWS call keeps its request ID in the error message, in the form `<Operation> request ID: <id>.`, for example `RunMicrovm request ID: <id>.`. A support case can quote it. This applies to `RunMicrovm`, `GetMicrovm`, `CreateMicrovmAuthToken`, `SuspendMicrovm`, and `TerminateMicrovm`. The SDK checkpoints the message. So the handler sees the request ID on the first run and on replay, and the execution history keeps it. A failed `TerminateMicrovm` call does not fail the operation. So a `TerminateMicrovm` request ID appears only in the terminate log entry and in the terminate step record. A message has no request ID when the AWS SDK error or output carries none, for example after a connection failure. A message also has no request ID when the error does not come from the Lambda MicroVMs service. For example, a `client` with role-assuming credentials calls STS inside each call, and an STS error carries the request ID of STS, not of the MicroVM operation. Each step adds the request ID to the message of the AWS SDK error itself, and does not wrap the error. So the error keeps its class, `name`, and `$retryable`. For an AWS SDK error, a custom `retryStrategy` receives the message without the request ID. So a strategy that matches the message, such as `createRetryStrategy({ retryableErrors: [/^Rate exceeded$/] })`, decides on the message of the service. After the strategy returns or throws, the error has the message with the request ID again. An error that the MicroVM operation creates itself, such as `MicrovmStateError` or "RunMicrovm returned no microvmId", has the request ID in its message when the strategy receives it. A custom client can throw one error object for several calls. The message then names only the last call.

```typescript
import {
  MicrovmError,
  MicrovmTimeoutError,
} from "@aws/durable-execution-sdk-js-extensions/compute/microvm";

try {
  await microvm(context, "build", input, config);
} catch (error) {
  if (error instanceof MicrovmTimeoutError) {
    // The MicroVM crashed or took too long.
  } else if (error instanceof MicrovmError) {
    // Any other MicroVM failure.
  }
}
```

The class is the same on the first run and on every replay, so code that branches on it stays deterministic. Other errors keep their own types:

- An invalid config throws `TypeError` or `RangeError` before any durable operation.
- A missing `executionRoleArn` throws `TypeError` before any durable operation. `RunMicrovm` accepts a launch without a role. The MicroVM then cannot call the durable callback APIs, so it cannot report the job result.
- An empty `imageIdentifier` or `executionRoleArn` is not checked before the launch. `RunMicrovm` rejects it with `ValidationException`, which is not retried. So the operation fails with `MicrovmLaunchError`.
- A job input over `MAX_JOB_INPUT_BYTES` throws `RangeError` before any durable operation. A job input that `JSON.stringify` cannot encode throws `TypeError` before any durable operation. See [Job inputs](#job-inputs).
- An error from a session handler's own code is not a `MicrovmError`. It reaches the caller as `ChildContextError`, as from `runInChildContext`.
- An SDK error from a durable operation that the handler ran keeps its type. This covers every type that the SDK rebuilds as its own class: `StepError`, `CallbackError`, `CallbackExternalError`, `CallbackTimeoutError`, `CallbackSubmitterError`, `InvokeError`, `ChildContextError`, `WaitForConditionError`, `PromiseCombinatorError`, and `BatchCompletionError`.
- A failed terminate is logged, not thrown.

A `MicrovmError` that leaves your own `runInChildContext` reaches the next caller as the SDK's `ChildContextError`. Its cause is a `StepError` whose `cause.name` is the MicroVM error type. The SDK rebuilds every error type it does not know this way.

### Defaults and limits

- The MicroVM gets the `INTERNET_EGRESS` connector. It needs egress to reach the Lambda callback APIs. For ingress, it gets `NO_INGRESS` with `run` hook delivery and `ALL_INGRESS` with HTTP delivery. If you set `ingressNetworkConnectors`, allow ingress whenever an input can exceed the `run` hook limit.
- The operation sets no idle policy. The idle policy counts only inbound endpoint traffic. A job receives none after its delivery, so an idle policy would suspend the MicroVM during the job.
- `name` must have at most 246 characters. The operations add a suffix to it, up to `.terminate` (10 characters), and the service accepts operation names of at most 256 characters. A longer name throws a `TypeError` before any durable operation. This applies to `microvm` and to `microvmSession`.
- A `vm.invoke` job name must have at most 247 characters. The job adds a suffix to it, up to `.callback` (9 characters), and the service accepts operation names of at most 256 characters. A longer job name throws a `TypeError` before the job creates its child context, callback, or request step.
- `timeout` must be between 1 second and 8 hours, because a MicroVM lives at most 8 hours. The MicroVM's `maximumDurationInSeconds` is `timeout` plus 5 minutes, capped at 8 hours.
- A job input can have at most `MAX_JOB_INPUT_BYTES` bytes as UTF-8 JSON: 6,283,264 bytes, 6 MiB minus 8 KiB. The worker accepts a job body of at most 6 MiB. The body adds less than 3 KiB of fields to the input. `microvm` and `vm.invoke` reject a larger input with a `RangeError` before any durable operation starts. The limit applies to both deliveries. See [Job inputs](#job-inputs).
- `heartbeatTimeout` starts when the callback is created, before the launch. So it must cover the launch, with its retries, and the boot. A throttled launch can take several minutes. With a shorter heartbeat timeout, the operation fails with `MicrovmTimeoutError` before the MicroVM sends its first heartbeat.
- The request step needs at least 11 seconds left in the invocation when it starts. It keeps a 10-second reserve before the invocation times out, and it starts a call only with at least 1 second left before the reserve. The launch step can run earlier in the same invocation, so the function timeout must cover it too. A function timeout of `retryWindow` plus 11 seconds, 71 seconds by default, leaves the first retry tier about its whole window. With less than 11 seconds left, every attempt fails with `MicrovmEndpointUnavailableError`, and the message of the final `MicrovmDeliveryError` names the function timeout. The Lambda default timeout is 3 seconds. With it, `microvm` runs small jobs in the `run` hook and fails every job that goes over HTTP: a job too large for the hook, a job with `request.path`, and every `microvmSession` job.

### Permissions

The function's execution role needs:

- `lambda:RunMicrovm` and `lambda:TerminateMicrovm`. Without `lambda:TerminateMicrovm`, every operation still returns its result, but every MicroVM runs until its timeout plus 5 minutes, at most 8 hours. The only sign is an error in the function's log.
- `lambda:CreateMicrovmAuthToken`, for HTTP delivery. Grant it unless every input is small.
- `lambda:PassNetworkConnector` on the connectors the MicroVM uses. RunMicrovm authorizes each connector separately. With the defaults, that is `arn:aws:lambda:<region>:aws:network-connector:aws-network-connector:*`.
- `iam:PassRole` on the MicroVM execution role.
- `lambda:GetMicrovm`, for HTTP delivery, from `microvm` and from `microvmSession`. A job over HTTP checks the MicroVM state after an HTTP 502 with `x-aws-proxy-error: MICROVM_CONNECT_FAILED` or a request without an answer. Without `lambda:GetMicrovm`, a job whose request gets that answer, or no answer, fails at once with a `MicrovmDeliveryError` whose message names `lambda:GetMicrovm`. The check runs after any such answer, at most once per 2 seconds. A role without `lambda:GetMicrovm` now fails a job whose request gets no answer, even when the MicroVM runs, for example a worker that takes more than 10 seconds to listen. Before, such a job logged a warning and succeeded.
- `lambda:SuspendMicrovm` on the MicroVM image, for a job with `suspendAfter`. The function calls it after the job. The MicroVM's role needs it only for `autoSuspendOnIdle`.

The function's role does not need `lambda:ResumeMicrovm`. The SDK does not resume a MicroVM; the service resumes it on the next request.

The MicroVM execution role (`executionRoleArn`) needs `lambda:SendDurableExecutionCallbackSuccess`, `lambda:SendDurableExecutionCallbackFailure`, and `lambda:SendDurableExecutionCallbackHeartbeat` on the function ARN (`arn:aws:lambda:<region>:<account>:function:<name>:*`).

### The contract with the code in the MicroVM

[`@aws/durable-execution-sdk-js-compute-worker`](../../aws-durable-execution-sdk-js-compute-worker) implements this contract. Use it, or implement the steps below yourself.

The image must enable the `run` lifecycle hook. The service then also requires the `ready` image hook. Lambda sends the `run` hook a JSON body whose `runHookPayload` field is a JSON string with this shape (exported as `MicrovmRunHookPayload`):

```json
{
  "version": 1,
  "region": "us-east-1",
  "job": {
    "callbackId": "<callback ID>",
    "heartbeatTimeoutSeconds": 60,
    "input": { "repo": "org/app", "commit": "abc123" }
  }
}
```

`job` is present only with `run` hook delivery. With HTTP delivery, the job arrives as the body of a POST to `/durable-execution/v1/job` (exported as `DEFAULT_MICROVM_JOB_PATH`), or to `request.path` when you set one. The body adds `version`, `region`, and `microvmId` (exported as `MicrovmJobRequest`):

```json
{
  "version": 1,
  "region": "us-east-1",
  "microvmId": "<MicroVM ID>",
  "callbackId": "<callback ID>",
  "heartbeatTimeoutSeconds": 60,
  "input": { "repo": "org/app", "commit": "abc123" }
}
```

A job request can arrive before the `run` hook, because the endpoint can accept requests before Lambda has sent the hook. So the body carries the MicroVM ID too. Ignore fields that you do not know, in the job request and in the `run` hook payload: a later release can add optional fields without changing `version`.

The code in the MicroVM must:

1. Return HTTP 200 from the `run` hook within the hook timeout (at most 60 seconds). A failed or timed-out `run` hook can send the MicroVM straight to `TERMINATING`.
2. Answer a job request with a 2xx status at once. The same job can arrive again, also after it ended, so ignore a second request for a callback ID that you already ran. Do not wait for the `run` hook before running a job request.
3. Run each job in the background.
4. Create its AWS clients after the `run` hook or the first job request arrives, not at image build. Lambda snapshots the running process at build time, and every MicroVM from the image shares that state.
5. When `heartbeatTimeoutSeconds` is set, call `SendDurableExecutionCallbackHeartbeat` more often than that interval, for example every third of it.
6. When the job ends, call `SendDurableExecutionCallbackSuccess` with a JSON result (at most 256 KB), or `SendDurableExecutionCallbackFailure` with an error.

## `microvmSession`: send several jobs to one MicroVM

`microvmSession` launches one MicroVM and runs a handler that sends it jobs over HTTP. The jobs share the MicroVM's files and processes, so a later job can use what an earlier job wrote. The session terminates the MicroVM when the handler returns or throws, and returns the handler's value.

```typescript
import { microvmSession } from "@aws/durable-execution-sdk-js-extensions/compute/microvm";

const result = await microvmSession(
  context,
  "pipeline",
  {
    imageIdentifier: process.env.MICROVM_IMAGE_ARN!,
    executionRoleArn: process.env.MICROVM_ROLE_ARN!,
    timeout: { hours: 2 }, // the whole session, at most 8 hours
  },
  async (vm, ctx) => {
    const build = await vm.invoke(ctx, "clone-build", { repo: event.repo }, {
      path: "/clone-build",
      timeout: { minutes: 15 },
      heartbeatTimeout: { seconds: 30 },
    });
    await ctx.waitForCallback("approval", sendApprovalRequest);
    const tests = await vm.invoke(ctx, "test", { build }, {
      path: "/test",
      timeout: { minutes: 10 },
      heartbeatTimeout: { seconds: 30 },
    });
    return { build, tests };
  },
);
```

The operation tree for this session:

```
pipeline                  Context (MicrovmSession)
├── pipeline.session      Step (MicrovmSessionId): generates the session ID
├── pipeline.launch       Step (MicrovmLaunch): RunMicrovm, client token = SHA-256 of the session ID
├── clone-build           Context (MicrovmSessionJob)
│   ├── clone-build.callback   Callback (MicrovmCallback)
│   └── clone-build.request    Step (MicrovmRequest)
├── approval              WaitForCallback
├── test                  Context (MicrovmSessionJob)
│   ├── test.callback          Callback (MicrovmCallback)
│   └── test.request           Step (MicrovmRequest)
└── pipeline.terminate    Step (MicrovmTerminate)
```

- The session ID is random and checkpointed. So the client token is unique per session and stable across retries and replays.
- The first job is sent right after the launch. The MicroVM endpoint holds or refuses requests until the `run` hook returns, and the request step retries a refused request inside its own attempt. So the session needs no separate readiness wait.
- Each `vm.invoke(ctx, name, input, options)` works like `microvm` with HTTP delivery, without its own launch and terminate. It returns the job's result. Without `path`, the job goes to the worker's `handler`.
- `vm.invoke` takes the context first, as `microvm` does. It creates the job's durable operations in that context. Pass the context that the call runs in: the handler's `ctx`, or a nested one, such as a `map` item's context. A durable operation created in a parent context from inside a child context fails the execution.
- The session `timeout` sets the MicroVM's lifetime: the service terminates it at the timeout plus 5 minutes. The timeout does not limit the handler or its jobs. When the image enables the `terminate` hook, a job still running when the service terminates the MicroVM fails at once, with a `MicrovmJobFailedError` whose message names `MicrovmTerminatedError`. Lambda does not call the hook for a suspended MicroVM. Such a job, or any job when the hook is disabled, waits for its own `timeout`, which can be up to 8 hours. So set a `heartbeatTimeout` on every `vm.invoke`. The job then fails at its heartbeat timeout after the MicroVM ends.
- A failed `vm.invoke` rejects inside the handler with a `MicrovmError`. The handler can catch it and continue with the same MicroVM. An uncaught error ends the session.
- The handler receives the session's child context as its second argument. Use it for durable operations between jobs, and `ctx.promise.all` to run jobs in parallel.
- Inside `ctx.promise.all`, a failed `vm.invoke` rejects with the SDK's `PromiseCombinatorError`, not with a `MicrovmError`. The MicroVM error type appears only as the `name` of an inner `cause`: `PromiseCombinatorError`, then `StepError`, then an `Error` named, for example, `MicrovmJobFailedError`. When that error ends the session, the checkpoint records only the outer type. So the caller of `microvmSession` gets a `PromiseCombinatorError` with no MicroVM type in its chain. To branch on the MicroVM error type, catch the `PromiseCombinatorError` inside the handler, and read the `name` of its innermost `cause`.
- `idlePolicy` is not set by default. A session that suspends its MicroVM needs it, with `autoResumeEnabled: true`. See [Suspending the MicroVM between jobs](#suspending-the-microvm-between-jobs).
- The session's value is checkpointed as the child context result. So it must be JSON-serializable, and it counts toward the checkpoint size limit.

### Suspending the MicroVM between jobs

A running MicroVM pays compute charges. A suspended MicroVM pays only for snapshot storage, and it keeps its memory and files. A session can suspend its MicroVM in two ways: with `autoSuspendOnIdle: true`, the worker suspends its own MicroVM when it is idle; with `suspendAfter: true` on a job, the durable function suspends it after that job. See [Suspending after a job](#suspending-after-a-job).

To suspend a MicroVM, set `idlePolicy` with `autoResumeEnabled: true`. The SDK does not resume a MicroVM; the service resumes it on the next request.

1. RunMicrovm requires all three fields of the idle policy. `maxIdleDurationSeconds` must be at least 60.
2. Set `maxIdleDurationSeconds` above `maximumDurationInSeconds` (the operation timeout plus 5 minutes). The idle timer counts only inbound requests, so a shorter value suspends a running job. A probe in us-east-1 measured this: the service suspended a MicroVM 66 seconds into a job, with a 60-second idle time. The service accepts values up to 2,147,483,647.
3. Set `suspendedDurationSeconds` to the session `timeout` or more.
4. Without `autoResumeEnabled`, a job after a suspend fails after its retries with `MicrovmDeliveryError`. The endpoint of the suspended MicroVM answers HTTP 502 with `x-aws-proxy-error: MICROVM_CONNECT_FAILED` to every request, and the MicroVM stays suspended. With the default retry strategy, the job fails after about 6 minutes.
5. A job that arrives more than about 5 seconds after a suspend takes about 1 s longer. The endpoint holds the request that resumes the MicroVM for about 750 milliseconds, measured in us-east-1.
6. For about 5 seconds after a suspend, the endpoint answers that 502 and does not resume the MicroVM, measured in us-east-1. The request step retries the 502. Its backoff reaches 7.75 seconds after 5 retries, so a job right after a suspend still arrives. With a `retryWindow` under about 9 seconds, the step retry strategy covers the rest of that window, at the cost of one or two more step attempts. A job sent right after a suspend can take up to about 10 seconds.
7. An execution in flight that launched before this version can fail its next job after a suspend. The code no longer resumes the MicroVM. A session that launched with `autoSuspendOnIdle` or an `idlePolicy` replays a launch checkpoint with `"resumeBeforeDelivery": true`, and the code ignores that field. A session that used `suspendAfter` without an idle policy also no longer resumes the MicroVM. In both cases, the next job after the suspend works only if the MicroVM was launched with `autoResumeEnabled: true`. Otherwise it fails after its retries with `MicrovmDeliveryError`.

```typescript
const idlePolicy = {
  autoResumeEnabled: true,
  maxIdleDurationSeconds: 86_400,   // above maximumDurationInSeconds
  suspendedDurationSeconds: 28_800, // the session timeout or more
};
```

Suspending is off by default, for three reasons:

1. The session needs the idle policy above.
2. With `autoSuspendOnIdle`, the MicroVM's role needs `lambda:SuspendMicrovm` on the image. That permission lets any MicroVM of the image suspend any other.
3. Background processes that an earlier job started stop while the MicroVM is suspended.

With `autoSuspendOnIdle: true`:

1. The session passes the idle time to the worker in the run hook payload. The default is 60 seconds, or the session `timeout` if that is shorter.
2. The worker counts its running jobs. When no job has run for the idle time, it calls SuspendMicrovm with its own MicroVM ID. A job that starts cancels the idle time, so the worker never suspends the MicroVM during a job.
3. The next `vm.invoke` sends its request. The service resumes the MicroVM on that request, or on a retry after the 5-second window.
4. The worker answers every job with 503 from the moment it starts to suspend, because a job accepted then would freeze with the MicroVM. The request step retries a 503.
5. The worker stops refusing jobs when the `resume` lifecycle hook arrives, or 30 seconds after the suspend. The service calls the `resume` hook on each auto-resume, before it forwards the request. So enable the `resume` hook in the image. Without it, the first job after a resume can wait up to 30 seconds. A `retryWindow` under 30 seconds then ends before the refusal, and the step retry strategy covers the rest. The default strategy does, at the cost of extra invocations. The hook also lets the worker suspend again after a resume that brings no job.

```typescript
await microvmSession(ctx, "pipeline", {
  ...config,
  idlePolicy,                           // autoResumeEnabled: true
  autoSuspendOnIdle: true,              // off by default
  autoSuspendIdleTime: { seconds: 60 }, // the default when suspending is on
}, handler);
```

The worker cannot see other work in the MicroVM. So it also suspends the MicroVM in these cases:

- Background processes that an earlier job started.
- A MicroVM that serves inbound traffic that is not a job, such as a preview environment waiting for an approval.

Leave suspending off for such a workload. A shorter `autoSuspendIdleTime` saves more compute during long waits, and makes back-to-back jobs more likely to pay for a resume. The job's `timeout` and `heartbeatTimeout` start before the resume, so they include it. Suspending does not extend the MicroVM's lifetime.

The session rejects these settings before it creates any durable operation: an `autoSuspendIdleTime` under 10 seconds, one longer than the session `timeout`, and an `autoSuspendIdleTime` while `autoSuspendOnIdle` is not `true`. With suspending on, a session whose `timeout` is under 10 seconds still does not suspend by default.

The worker reads its idle time once, from the run hook payload of the launch. RunMicrovm sets the idle policy once, at the launch. So a deploy that changes `autoSuspendOnIdle` or `idlePolicy` does not change what a running MicroVM does.

A session MicroVM lives at most its session `timeout` plus 5 minutes, and never longer than 8 hours. After the MicroVM ends, the next `vm.invoke` reports it this way:

- A terminated MicroVM's endpoint answers HTTP 502 with `x-aws-proxy-error: MICROVM_CONNECT_FAILED`, measured in us-east-1. After that answer, or a request without an answer, the request step calls GetMicrovm, at most once per 2 seconds. A MicroVM that no longer exists, or that is terminating or terminated, then fails the job at once with a `MicrovmNotRunningError`. It is a `MicrovmDeliveryError`, and it is not retried. The message ends with the request ID of the call that reported the state, for example `GetMicrovm request ID: <id>.` A `microvm` job over HTTP runs the same check.
- A `SUSPENDING` or `SUSPENDED` MicroVM gives the same 502. The check then lets the request step keep sending the job, and the service resumes the MicroVM.
- When GetMicrovm is denied, the job fails at once with a `MicrovmDeliveryError` whose message names `lambda:GetMicrovm`. When GetMicrovm fails otherwise, for example with throttling or a server error, the request step logs one warning per step attempt, so up to 5 with the default retry strategy: `GetMicrovm failed, so the operation could not check whether the MicroVM has ended. The request step keeps sending the job.` The request step then treats the 502 as a MicroVM that is still starting. So the job then fails with a plain `MicrovmDeliveryError`, only after both retry tiers: 5 step attempts with the default retry strategy, each up to the 60-second `retryWindow`. Each attempt bills Lambda compute while it retries.
- A booting MicroVM gives no such sign, because its endpoint holds the request until the worker listens. That holds unless the worker takes more than 10 seconds to start listening. Then the first delivery gets no answer, and the operation makes one GetMicrovm call. So a session whose MicroVM runs makes no extra call, except in that case. A role without `lambda:GetMicrovm` fails a job whose request gets no answer, even when the MicroVM runs.
- Every session, and every `microvm` job over HTTP, calls CreateMicrovmAuthToken before the first request, and again after a 401 or 403. The API model lists `ResourceNotFoundException` for that call. That answer fails the job at once with a `MicrovmNotRunningError`, whose message ends with `CreateMicrovmAuthToken request ID: <id>.`. For a terminated MicroVM whose record still exists, the call issues a token, measured in us-east-1. The live service's answer for a removed MicroVM is not verified.

The session needs the same permissions as `microvm` with HTTP delivery, including `lambda:CreateMicrovmAuthToken` and `lambda:GetMicrovm`. It does not need `lambda:ResumeMicrovm`.

With `autoSuspendOnIdle: true`, the MicroVM's execution role needs `lambda:SuspendMicrovm` for the worker's self-suspend. The action authorizes on the MicroVM image, so the statement names the image ARN (`arn:aws:lambda:<region>:<account>:microvm-image:<name>`). A MicroVM can then suspend any MicroVM from the same image, not only itself. So code in one MicroVM can suspend another during its job, and that job then waits until its `heartbeatTimeout` or its `timeout`. Use one image per trust boundary. Without the permission, the worker logs a warning, and the MicroVM keeps running.

### Suspending after a job

`suspendAfter: true` in the options of `vm.invoke` makes the durable function suspend the MicroVM after this job. It is an option of one job, not of the session. `microvm` rejects it in `config.request` with a `TypeError`, because `microvm` terminates its MicroVM after its one job. A value that is not a boolean throws a `TypeError` too, before the job's durable operations start.

```typescript
// config sets idlePolicy with autoResumeEnabled: true.
const result = await microvmSession(context, "pipeline", config, async (vm, ctx) => {
  const build = await vm.invoke(ctx, "build", input, {
    timeout: { minutes: 15 },
    suspendAfter: true,
  });
  await ctx.waitForCallback("approval", sendApprovalRequest);
  return vm.invoke(ctx, "deploy", build, {
    timeout: { minutes: 10 },
    heartbeatTimeout: { seconds: 120 },
  });
});
```

What happens:

1. The job runs as any other job. The worker does nothing extra.
2. When the job's result arrives, the durable function calls `SuspendMicrovm` with the session's MicroVM ID. The call runs inside the job's child context (subtype `MicrovmSessionJob`), before the child context returns. It happens for a job that succeeds and for a job that fails.
3. The call is not a step and has no checkpoint of its own. The child context's completion checkpoint covers it. A replay of a completed job does not run the child context again, so it sends no second suspend.
4. A failed `SuspendMicrovm` call logs a warning and does not fail the job. The job returns its result.
5. The next job sends its request. The service resumes the MicroVM on that request, or on a retry after the 5-second window. With a `retryWindow` under about 9 seconds, the step retry strategy covers the rest of that window, at the cost of one or two more step attempts. A job sent right after a suspend can take up to about 10 seconds. The session keeps no record of the suspend, so a replay changes nothing.

The setting works with or without `autoSuspendOnIdle`. With both, the idle time applies after each resume. Both need the `idlePolicy` with `autoResumeEnabled: true` of [Suspending the MicroVM between jobs](#suspending-the-microvm-between-jobs).

The durable function does not guard `suspendAfter`. These rules are yours to keep:

1. Use it only on the job before a long wait, such as a durable wait or a callback. Do not use it on back-to-back jobs, because each suspend writes a snapshot, and each resume adds about 1 second before the next job. Do not use it on the last job. The session terminates the MicroVM after its handler returns, so the snapshot is wasted.
2. Do not use it on a job that runs next to other jobs of the session: `map`, `parallel`, and promise combinators. Those jobs freeze until the next request resumes the MicroVM, and can hit their heartbeat timeout.
3. The suspend runs inside the job's child context, so it follows the child context replay rules. A result larger than the child context checkpoint limit makes the child context run again on replay, and each run suspends again.
4. A retry after the Lambda invocation fails can send the suspend again. The invocation can also end while the call runs, when other operations wait. The call is then sent again. Suspending a suspended MicroVM succeeds.
5. A job that fails by `timeout` or `heartbeatTimeout` still runs the suspend. A job that still runs in the MicroVM is then frozen, not stopped.
6. Add or remove `suspendAfter` only in a new function version. It changes what the session does on replay.

It needs:

1. `lambda:SuspendMicrovm` on the MicroVM image in the function's execution role. Without it, the call fails, the function logs a warning, and the MicroVM keeps running. The MicroVM's role does not need this permission for `suspendAfter`. So code in a MicroVM cannot suspend another MicroVM through it. The MicroVM's role needs it only for `autoSuspendOnIdle`.
2. An `idlePolicy` with `autoResumeEnabled: true` on the session. Without it, the next job fails after its retries with `MicrovmDeliveryError`.
3. The `resume` hook in the image. Without it, the worker refuses the next job with HTTP 503 for up to 30 seconds after a suspend.
4. A `heartbeatTimeout` on the next job of at least its `retryWindow` plus 30 seconds. The heartbeat timeout starts before delivery, so it includes the resume and the refusal.

## Best practices for MicroVM operations

The operations retry network and service failures. They launch and terminate the MicroVM. They do not check every setting of your function and your deploy. This section lists what your durable function and your deploy must do. Each rule states what happens if you break it. The rules for the job handlers in the MicroVM are in the worker's [best practices for job handlers](../../aws-durable-execution-sdk-js-compute-worker/docs/worker.md#best-practices-for-job-handlers).

### Deploys and versions

1. Invoke the durable function through a published version or an alias, not `$LATEST`.
   - Lambda pins an execution that starts through a version or an alias to that version. So every replay and every step retry runs the same code and the same environment variables. See [Invoking Lambda durable functions](https://docs.aws.amazon.com/lambda/latest/dg/durable-invoking.html).
   - Lambda does not pin an execution that starts through `$LATEST`. After a deploy, the execution resumes on the new code.
   - So under `$LATEST`, a launch step that retries after a deploy can fail with `MicrovmLaunchError`. A MicroVM that an earlier attempt of that step created can then keep running, and be billed, until its maximum duration: the operation timeout plus 5 minutes, at most 8 hours.
2. Read a launch setting inside a step when it comes from a source that can change during an execution. Examples are SSM Parameter Store, AppConfig, and S3 objects.
   - Version pinning does not cover such a source. So a value read outside a step can differ between two attempts of the launch step.
   - A changed value can fail the launch, as in rule 1.
   - A step checkpoints its result. So every replay, and every retry of the launch, uses the value that the step read.
3. Under `$LATEST`, let executions from an earlier build end before you deploy a new build.
   - The MicroVM packages are experimental. A new release can change the durable operations that they create and the fields of their checkpoints.
   - So an execution that replays on a newer build can fail.
   - An execution that started through a version or an alias keeps its build.

### Function timeout

1. Set the function timeout so that each request step starts with at least 11 seconds left in the invocation.
   - The request step keeps a 10-second reserve before the invocation times out. It starts a call only with at least 1 second left before the reserve. [Defaults and limits](#defaults-and-limits) explains both.
   - So an attempt of the request step that starts with less than 11 seconds left fails at once.
   - With a function timeout under 11 seconds, every attempt fails. The job then fails with a `MicrovmDeliveryError` whose message says to raise the function timeout.
   - Every job over HTTP has a request step. So the Lambda default timeout of 3 seconds fails every such job.
2. To give the first retry tier its whole window, set the function timeout to `request.retryWindow` plus 11 seconds, 71 seconds with the default window. Add the time of the launch step, which can run in the same invocation. With a shorter timeout, the first tier ends early, and the step retry strategy makes more attempts, each in another invocation.
3. On a compute other than Lambda, give the durable function a Lambda context whose `getRemainingTimeInMillis()` returns the time left in milliseconds, or give it no Lambda context. The operations read the function from `context.lambdaContext`.
   - Without the function, or with a result that is not a finite number, the request step assumes no deadline. Only the retry window then limits the first tier.
   - A `getRemainingTimeInMillis()` that throws fails the request step with its error. The default retry strategy does not retry a plain `Error`. So the job fails with `MicrovmDeliveryError`. The core SDK reads such a reader as no deadline. The MicroVM operations fail instead.

### Job inputs

1. Pass an input whose JSON form is the value that the job needs.
   - The operation sends `JSON.stringify(input)`. The worker passes the parsed JSON to the handler.
   - `microvm` and `vm.invoke` encode the input once, when you call them. So a `toJSON` method runs once per call. The size check measures that text, and the job body sends that same text.
   - So `NaN` and `Infinity` arrive as `null`, a `Date` arrives as a string, and a property whose value is `undefined` is missing.
   - A value that `JSON.stringify` cannot serialize, such as a `BigInt`, fails the call before any durable operation starts. The call throws a `TypeError` whose message names the operation. Its `cause` is the error of `JSON.stringify`.
2. Keep the input's JSON form within `MAX_JOB_INPUT_BYTES` (6,283,264 bytes, 6 MiB minus 8 KiB). Pass larger data by reference, for example as an S3 key.
   - The job body is the input as UTF-8 JSON, plus the callback ID and a few other fields.
   - The worker refuses a job body over 6 MiB (6,291,456 bytes), and does not run the job.
   - The other fields take less than 3 KiB. So an input within the limit always fits in the body.
   - `microvm` and `vm.invoke` measure the input in UTF-8 bytes of `JSON.stringify(input)`. So "é" counts 2 bytes, and "😀" counts 4.
   - `microvm` and `vm.invoke` reject a larger input with a `RangeError` before any durable operation starts.
   - So an oversized `microvm` input launches no MicroVM. An oversized `vm.invoke` input sends no request.
3. If you set `ingressNetworkConnectors`, allow ingress for every job that goes over HTTP.
   - A `microvm` job goes over HTTP when its `run` hook payload exceeds 4,096 code points, or when it sets `request.path`. Every `microvmSession` job goes over HTTP.
   - The operation passes your connectors to `RunMicrovm` as they are.
   - So without ingress, a job over HTTP cannot reach the MicroVM, and the job fails.
   - See [How the job reaches the MicroVM](#how-the-job-reaches-the-microvm).

### The HTTP job route

1. Answer the job at the route itself, with a 2xx status. Do not redirect, and do not put a proxy that redirects in front of the route.
   - The operation does not follow redirects.
   - So a 3xx answer fails the job with `MicrovmDeliveryError`, without a retry. See [Retries in two tiers](#retries-in-two-tiers).
2. Write the path by the rules in [How the job reaches the MicroVM](#how-the-job-reaches-the-microvm), and not under `/aws/lambda-microvms/`. The lifecycle hooks use that prefix. `microvm` and `vm.invoke` reject any other path with a `TypeError`, before any durable operation starts.

### Sessions and auto-suspend

1. Set `autoSuspendOnIdle: true` whenever you set `autoSuspendIdleTime`. Set `autoSuspendIdleTime` to at least 10 seconds, and to at most the session `timeout`.
   - Without `autoSuspendOnIdle: true`, `microvmSession` rejects any `autoSuspendIdleTime` with a `TypeError`.
   - With it, `microvmSession` rejects an `autoSuspendIdleTime` under 10 seconds, or longer than the session `timeout`, with a `RangeError`.
   - `microvmSession` rejects with either error before it starts any durable operation. See [Suspending the MicroVM between jobs](#suspending-the-microvm-between-jobs).
2. Change `autoSuspendOnIdle` or `idlePolicy` only in a new published version.
   - Under `$LATEST`, a launch step that retries after the change can fail with `MicrovmLaunchError`, as [Deploys and versions](#deploys-and-versions) describes.
   - A running MicroVM keeps the idle time and the idle policy of its launch.
3. Set `idlePolicy` with `autoResumeEnabled: true` on every session that suspends its MicroVM, with `autoSuspendOnIdle` or `suspendAfter`.
   - The SDK does not resume a MicroVM; the service resumes it on the next request.
   - Set `maxIdleDurationSeconds` above `maximumDurationInSeconds`, and `suspendedDurationSeconds` to the session `timeout` or more. A shorter `maxIdleDurationSeconds` suspends a running job, because the idle timer counts only inbound requests.
   - Without `autoResumeEnabled`, a job after a suspend fails after its retries with `MicrovmDeliveryError`.
4. Set `suspendAfter` only on the job before a long wait, and give the next job a `heartbeatTimeout` of at least its `retryWindow` plus 30 seconds.
   - On back-to-back jobs, each suspend and resume adds latency and a snapshot.
   - Never set it on a job that runs next to other jobs of the session (`map`, `parallel`, promise combinators). Those jobs freeze until the next request resumes the MicroVM.
   - A shorter heartbeat timeout can fail the next job with `MicrovmTimeoutError` while the MicroVM resumes.
   - Grant `lambda:SuspendMicrovm` on the image to the function's role, not to the MicroVM's role.
   - Add or remove `suspendAfter` only in a new function version.
5. Pass `vm.invoke` the context that the call runs in: the session handler's `ctx`, or a nested context such as a `map` item's context. Do not pass the outer `context` of the durable function. A durable operation that is created in a parent context from inside a child context fails the execution. See [`microvmSession`](#microvmsession-send-several-jobs-to-one-microvm).
6. Call `vm.invoke(ctx, name, input, options)` with the context first, and pass `microvmSession` a function as its handler. The TypeScript types require both.
   - The session calls the handler after the launch, inside its child context. So a handler that is not a function fails the session with a `TypeError`, wrapped in `ChildContextError`, after the MicroVM has launched. The terminate step still ends the MicroVM.
   - `vm.invoke` checks the job name, the options, and the input, and then calls `runInChildContext` on its first argument. So a first argument that is not a durable context makes `vm.invoke` throw a `TypeError`, after the MicroVM has launched. A call in the shape `vm.invoke(name, input, options)` rejects before that, with the `TypeError` of the job name or options check. When the error ends the handler, the terminate step still ends the MicroVM.

### Retry strategies

1. Keep the default retry strategy unless you need another policy. A `retryStrategy` replaces it for the launch, request, and terminate steps.
   - The default decides by `error.name`, by the Node.js `code` of a connection error, and by the AWS SDK's `$retryable` field. It allows 5 attempts. [Retries in two tiers](#retries-in-two-tiers) lists the errors that it retries.
   - A strategy that does not retry throttling or connection errors fails the terminate step on such an error.
   - So the MicroVM keeps running, and is billed, until its maximum duration.
2. In a custom strategy, match an AWS error by `error.name`, or with `instanceof` on its AWS SDK class.
   - The name is the error code that the service returns, such as `ThrottlingException`.
   - The API model defines these names. It does not define the message text.
   - So a strategy that matches `error.message` can change its decisions when the service changes a message.

### Custom clients and test fakes

1. Keep the AWS SDK's default retry settings on a custom `client`.
   - The client retries throttling and server errors inside one step attempt.
   - With `maxAttempts: 1`, each such error ends the step attempt.
   - The step retry strategy then waits 2 to 16 seconds between attempts, and allows 5 attempts in total.
   - So a short burst of throttling can use up the 5 attempts and fail the step.
2. Make a custom `client` or a fake return outputs in the AWS SDK shape, with `$metadata`, and throw the AWS SDK's error classes.
   - A `RunMicrovm` output without `microvmId` fails the launch with `MicrovmLaunchError`.
   - The default retry strategy reads `name`, `code`, and `$retryable`. So it does not retry a plain `Error` without a connection error `code`.
   - The operations add the request ID only to the message of a `LambdaMicrovmsServiceException` whose `$metadata.requestId` is set. A plain error, or a frozen one, keeps its message without the request ID.
3. In tests, mock the client with `aws-sdk-client-mock`, and reject with the AWS SDK's error classes, for example `new ThrottlingException({ $metadata: {}, message: "Rate exceeded" })`. Create a new error object for each call. An error object that a fake throws for several calls gets a message that names only the last call. See [Errors](#errors).

### Permissions and monitoring

1. Grant `lambda:TerminateMicrovm` with the other actions in [Permissions](#permissions). Without it, every MicroVM runs, and is billed, until its maximum duration.
2. Create an alarm on the terminate failure log line, for example with a CloudWatch Logs metric filter.
   - A failed terminate does not fail the operation. The operation logs an error whose message starts with `MicroVM "<name>": terminate failed for <id>`.
   - The MicroVM then keeps running, and is billed, until its maximum duration: the `timeout` plus 5 minutes, at most 8 hours.
   - The log line is the only sign of the failure. So only an alarm on it reports the failure.
   - In the cases that [What it does](#what-it-does) lists, the terminate step never runs, and no log line appears.
