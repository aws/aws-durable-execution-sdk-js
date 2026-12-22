import { describe, expect, it } from "vitest";
import type { Context } from "aws-lambda";
import {
  type DurableContext,
  DurableExecutionInvocationInputWithClient,
  InvocationStatus,
  withDurableExecution,
} from "../index";
import type { DurableExecutionClient } from "../types/durable-execution";
import type {
  CheckpointDurableExecutionRequest,
  CheckpointDurableExecutionResponse,
  GetDurableExecutionStateResponse,
  OperationUpdate,
  WireOperation,
} from "../types/wire";
import { type DagContext, dag } from "./index";

type StoredOperation = Record<string, unknown> & { Id: string };

/**
 * An in-memory service that stores the operations of one execution. It
 * applies START, SUCCEED and FAIL. The test completes waits by hand.
 */
class InMemoryClient implements DurableExecutionClient {
  readonly operations = new Map<string, StoredOperation>();
  private token = 0;

  constructor() {
    this.operations.set("EXECUTION", {
      Id: "EXECUTION",
      Type: "EXECUTION",
      Status: "STARTED",
      StartTimestamp: new Date(),
      ExecutionDetails: { InputPayload: "{}" },
    });
  }

  get currentToken(): string {
    return `token-${this.token}`;
  }

  async getExecutionState(): Promise<GetDurableExecutionStateResponse> {
    return { Operations: this.wire() };
  }

  async checkpoint(
    request: CheckpointDurableExecutionRequest,
  ): Promise<CheckpointDurableExecutionResponse> {
    for (const update of request.Updates ?? []) {
      this.apply(update);
    }
    this.token++;
    return {
      CheckpointToken: this.currentToken,
      NewExecutionState: undefined,
    } as CheckpointDurableExecutionResponse;
  }

  wire(): WireOperation[] {
    return [...this.operations.values()] as unknown as WireOperation[];
  }

  private apply(update: OperationUpdate): void {
    const id = update.Id as string;
    const previous: Record<string, unknown> = this.operations.get(id) ?? {};
    const operation: StoredOperation = {
      StartTimestamp: new Date(),
      ...previous,
      Id: id,
      Type: update.Type,
      Name: update.Name ?? previous.Name,
      ParentId: update.ParentId ?? previous.ParentId,
      SubType: update.SubType ?? previous.SubType,
    };
    const details =
      operation.Type === "CONTEXT" ? "ContextDetails" : "StepDetails";
    if (update.Action === "START") {
      operation.Status = operation.Type === "WAIT" ? "PENDING" : "STARTED";
    } else if (update.Action === "SUCCEED") {
      operation.Status = "SUCCEEDED";
      operation[details] = { Result: update.Payload };
    } else if (update.Action === "FAIL") {
      operation.Status = "FAILED";
      operation[details] = { Error: update.Error };
    }
    this.operations.set(id, operation);
  }
}

const lambdaContext = (requestId: string): Context =>
  ({
    awsRequestId: requestId,
    getRemainingTimeInMillis: () => 300_000,
  }) as unknown as Context;

function invoke(
  handler: ReturnType<typeof withDurableExecution>,
  client: InMemoryClient,
  requestId: string,
  updatedOperationIds?: string[],
): ReturnType<ReturnType<typeof withDurableExecution>> {
  return handler(
    new DurableExecutionInvocationInputWithClient(
      {
        DurableExecutionArn:
          "arn:aws:lambda:us-east-1:000000000000:function:f:1/durable-execution/e/1",
        CheckpointToken: client.currentToken,
        UpdatedOperationIds: updatedOperationIds,
        InitialExecutionState: { Operations: client.wire() },
      },
      client,
    ),
    lambdaContext(requestId),
  );
}

/** Runs a DAG and keeps its context, so the handler can call it later. */
async function runDagAndKeepContext(
  ctx: DurableContext,
): Promise<DagContext | undefined> {
  let saved: DagContext | undefined;
  try {
    await dag(ctx, "d", (d) => {
      saved = d;
      d.step("a", [], async () => 1);
    });
  } catch {
    // A valid registration fails with the internal not-implemented error.
  }
  return saved;
}

function lateCallCaught(saved: DagContext | undefined): unknown {
  try {
    saved?.step("late", [], async () => 1);
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("late DAG registration after the DAG ends", () => {
  it("fails the execution when the handler catches the error", async () => {
    const client = new InMemoryClient();
    let caught: unknown;
    const handler = withDurableExecution(async (_event, ctx) => {
      const saved = await runDagAndKeepContext(ctx);
      caught = lateCallCaught(saved);
      return "done";
    });

    const output = await invoke(handler, client, "request-1");

    expect((caught as Error | undefined)?.name).toBe(
      "DagRegistrationClosedError",
    );
    expect(output).toMatchObject({
      Status: InvocationStatus.FAILED,
      Error: { ErrorType: "DagRegistrationClosedError" },
    });
  });

  it("fails the execution before a later wait can suspend it", async () => {
    // Without the execution-fatal record, the wait suspends the invocation.
    // The replay then rebuilds the DAG from its checkpoint and ends SUCCEEDED.
    const client = new InMemoryClient();
    const handler = withDurableExecution(async (_event, ctx) => {
      const saved = await runDagAndKeepContext(ctx);
      lateCallCaught(saved);
      await ctx.wait("pause", { seconds: 1 });
      return "done";
    });

    const output = await invoke(handler, client, "request-1");

    expect(output).toMatchObject({
      Status: InvocationStatus.FAILED,
      Error: { ErrorType: "DagRegistrationClosedError" },
    });
    expect(
      [...client.operations.values()].some((op) => op.Type === "WAIT"),
    ).toBe(false);
  });
});
