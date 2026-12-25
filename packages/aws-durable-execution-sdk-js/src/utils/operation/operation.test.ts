import { describe, it, expect } from "vitest";
import {
  LambdaClient,
  GetDurableExecutionStateCommand,
} from "@aws-sdk/client-lambda";
import type { Operation, ErrorObject } from "../../types/wire";
import {
  BatchCompletionError,
  DurableOperationError,
  StepError,
} from "../../errors/durable-error/durable-error";
import { toOperationInfo } from "./operation";
import { markBatchFullResultPayload } from "../serdes/replay-payload-marker";

const callback = (error?: ErrorObject): Operation => ({
  Id: "callback",
  StartTimestamp: new Date(0),
  Type: "CALLBACK",
  Status: "FAILED",
  CallbackDetails: { CallbackId: "callback-id", Error: error },
});

describe("operation plugin error metadata", () => {
  it.each([
    undefined,
    {},
    { FutureDetail: undefined } as ErrorObject,
    {
      ErrorType: undefined,
      ErrorMessage: undefined,
      ErrorData: undefined,
      StackTrace: undefined,
    },
  ])("does not invent an error from zero details (%j)", (error) => {
    const operation = callback(error);
    expect(toOperationInfo(operation).error).toBeUndefined();
    expect(operation.CallbackDetails?.Error).toBe(error);
    expect(toOperationInfo(operation)).toMatchObject({
      id: "callback",
      type: "CALLBACK",
      status: "FAILED",
    });
  });

  it.each([
    { ErrorType: "" },
    { ErrorMessage: "" },
    { ErrorData: "" },
    { StackTrace: [] },
    { ErrorData: "partial details" },
    {
      ErrorType: "ExternalError",
      ErrorMessage: "failure",
      ErrorData: "details",
      StackTrace: ["source:1"],
    },
    { FutureDetail: "preserve" },
  ])(
    "retains existing conversion for nonempty or unrecognized error shapes (%j)",
    (error) => {
      const operation = callback(error as ErrorObject);
      expect(toOperationInfo(operation).error).toBeInstanceOf(
        DurableOperationError,
      );
      expect(operation.CallbackDetails?.Error).toBe(error);
    },
  );

  it.each(["StepDetails", "ContextDetails", "ChainedInvokeDetails"] as const)(
    "does not invent error metadata for empty %s",
    (details) => {
      expect(
        toOperationInfo({
          Id: "operation",
          Type: "STEP",
          StartTimestamp: new Date(0),
          Status: "FAILED",
          [details]: { Error: {} },
        }).error,
      ).toBeUndefined();
    },
  );

  it("recognizes the actual Lambda client's empty error response", async () => {
    const client = new LambdaClient({
      region: "us-west-2",
      credentials: { accessKeyId: "local-test", secretAccessKey: "local-test" },
      requestHandler: {
        handle: async () => ({
          response: {
            statusCode: 200,
            headers: { "content-type": "application/json" },
            body: Buffer.from(
              JSON.stringify({
                Operations: [{ ...callback({}), StartTimestamp: 0 }],
              }),
            ),
          },
        }),
      },
    });
    try {
      const state = await client.send(
        new GetDurableExecutionStateCommand({
          DurableExecutionArn: "local-execution",
          CheckpointToken: "local-token",
        }),
      );
      expect(state.Operations?.[0].CallbackDetails?.Error).toEqual({});
      expect(Object.keys(state.Operations![0].CallbackDetails!.Error!)).toEqual(
        [],
      );
      expect(toOperationInfo(state.Operations![0]).error).toBeUndefined();
    } finally {
      client.destroy();
    }
  });
});

describe("operation plugin error class for BatchCompletionError", () => {
  const batchError = new BatchCompletionError(
    "CUSTOM_COMPLETION_FAILED",
  ).toErrorObject();

  it("keeps BatchCompletionError for a failed context", () => {
    const info = toOperationInfo({
      Id: "ctx",
      StartTimestamp: new Date(0),
      Type: "CONTEXT",
      Status: "FAILED",
      ContextDetails: { Error: batchError },
    });

    expect(info.error).toBeInstanceOf(BatchCompletionError);
  });

  it("rebuilds the same error from a failed step as StepError", () => {
    const info = toOperationInfo({
      Id: "step",
      StartTimestamp: new Date(0),
      Type: "STEP",
      Status: "FAILED",
      StepDetails: { Error: batchError },
    });

    expect(info.error).toBeInstanceOf(StepError);
  });
});

describe("operation result", () => {
  it("strips the internal batch full-result marker", () => {
    const payload = JSON.stringify({
      all: [],
      completionReason: "ALL_COMPLETED",
    });
    const operation: Operation = {
      Id: "context",
      Type: "CONTEXT",
      Status: "SUCCEEDED",
      StartTimestamp: new Date(0),
      ContextDetails: {
        Result: markBatchFullResultPayload(payload),
      },
    };

    expect(toOperationInfo(operation).result).toBe(payload);
  });
});
