import { describe, it, expect } from "vitest";
import { createTestDurableContext } from "../../testing/create-test-durable-context";
import {
  CompletionOutcome,
  completeBatch,
  continueBatch,
  OperationSubType,
} from "../../types";
import { OperationStatus, OperationType } from "../../types/wire";
import { hashId } from "../../utils/step-id-utils/step-id-utils";
import { retryPresets } from "../../utils/retry/retry-presets/retry-presets";
import {
  BatchCompletionError,
  CallbackSubmitterError,
  ChildContextError,
  DurableOperationError,
  StepError,
} from "./durable-error";

const quorum = async (
  context: ReturnType<typeof createTestDurableContext>["context"],
): Promise<unknown> =>
  context.runInChildContext("quorum", async (child) => {
    const result = await child.map("calls", [0, 1], async () => "ok", {
      completionConfig: {
        shouldComplete: ({ completedCount }) =>
          completedCount >= 1
            ? completeBatch(CompletionOutcome.FAILED)
            : continueBatch(),
      },
    });
    result.throwIfError();
    return result.getResults();
  });

const catchError = async (work: Promise<unknown>): Promise<unknown> => {
  try {
    await work;
  } catch (error) {
    return error;
  }
  throw new Error("expected the work to throw");
};

describe("BatchCompletionError across runInChildContext", () => {
  it("keeps the class and completionReason on a live run", async () => {
    const { context } = createTestDurableContext();

    const error = await catchError(quorum(context));

    expect(error).toBeInstanceOf(ChildContextError);
    const cause = (error as ChildContextError).cause;
    expect(cause).toBeInstanceOf(BatchCompletionError);
    expect((cause as BatchCompletionError).completionReason).toBe(
      "CUSTOM_COMPLETION_FAILED",
    );
  });

  it("keeps the class and completionReason on replay", async () => {
    const saved = new BatchCompletionError(
      "CUSTOM_COMPLETION_FAILED",
    ).toErrorObject();
    const { context } = createTestDurableContext({
      existingOperations: [
        {
          Id: hashId("1"),
          Type: OperationType.CONTEXT,
          SubType: "RunInChildContext",
          Name: "quorum",
          StartTimestamp: new Date(),
          Status: OperationStatus.FAILED,
          ContextDetails: { Error: saved },
        },
      ] as never,
    });

    const error = await catchError(quorum(context));

    expect(error).toBeInstanceOf(ChildContextError);
    const cause = (error as ChildContextError).cause;
    expect(cause).toBeInstanceOf(BatchCompletionError);
    expect((cause as BatchCompletionError).completionReason).toBe(
      "CUSTOM_COMPLETION_FAILED",
    );
  });

  it("keeps errorData unchanged through a checkpoint", () => {
    const withoutData = DurableOperationError.fromErrorObject(
      new BatchCompletionError("CUSTOM_COMPLETION_FAILED").toErrorObject(),
      { preserveBatchCompletionError: true },
    );
    expect(withoutData.errorData).toBeUndefined();

    const withData = DurableOperationError.fromErrorObject(
      new BatchCompletionError(
        "CUSTOM_COMPLETION_FAILED",
        undefined,
        undefined,
        "caller-data",
      ).toErrorObject(),
      { preserveBatchCompletionError: true },
    );
    expect(withData.errorData).toBe("caller-data");
    expect((withData as BatchCompletionError).completionReason).toBe(
      "CUSTOM_COMPLETION_FAILED",
    );
  });

  it("rebuilds any valid reason from the default message", () => {
    const rebuilt = DurableOperationError.fromErrorObject(
      new BatchCompletionError("FAILURE_TOLERANCE_EXCEEDED").toErrorObject(),
      { preserveBatchCompletionError: true },
    );

    expect((rebuilt as BatchCompletionError).completionReason).toBe(
      "FAILURE_TOLERANCE_EXCEEDED",
    );
  });

  it("reads the reason at the end of a custom message", () => {
    const rebuilt = DurableOperationError.fromErrorObject(
      new BatchCompletionError(
        "CUSTOM_COMPLETION_FAILED",
        "quorum lost (MIN_SUCCESSFUL_REACHED)",
      ).toErrorObject(),
      { preserveBatchCompletionError: true },
    );

    expect((rebuilt as BatchCompletionError).completionReason).toBe(
      "MIN_SUCCESSFUL_REACHED",
    );
  });

  it("falls back to CUSTOM_COMPLETION_FAILED when the message carries no valid reason", () => {
    for (const message of [
      "custom message",
      "Batch completed as failed by shouldComplete (NOT_A_REASON)",
      "Batch completed as failed by shouldComplete (constructor)",
    ]) {
      const rebuilt = DurableOperationError.fromErrorObject(
        {
          ErrorType: "BatchCompletionError",
          ErrorMessage: message,
        },
        { preserveBatchCompletionError: true },
      );

      expect(rebuilt).toBeInstanceOf(BatchCompletionError);
      expect((rebuilt as BatchCompletionError).completionReason).toBe(
        "CUSTOM_COMPLETION_FAILED",
      );
      expect(rebuilt.message).toBe(message);
    }
  });

  it("keeps StepError when a step function throws BatchCompletionError", async () => {
    const { context } = createTestDurableContext();

    const error = await catchError(
      (async () => {
        await context.step(
          "validate",
          async () => {
            throw new BatchCompletionError("CUSTOM_COMPLETION_FAILED");
          },
          { retryStrategy: retryPresets.noRetry },
        );
      })(),
    );

    expect(error).toBeInstanceOf(StepError);
    expect(error).not.toBeInstanceOf(BatchCompletionError);
    expect((error as StepError).cause?.name).toBe("BatchCompletionError");
  });

  it("maps a BatchCompletionError from a waitForCallback submitter to CallbackSubmitterError", async () => {
    const { context } = createTestDurableContext({
      existingOperations: [
        {
          Id: hashId("1-1"),
          Type: OperationType.CALLBACK,
          SubType: OperationSubType.CALLBACK,
          Name: undefined,
          StartTimestamp: new Date(),
          Status: OperationStatus.STARTED,
          CallbackDetails: { CallbackId: "callback-id" },
        },
      ] as never,
    });

    const error = await catchError(
      context.waitForCallback(
        "cb",
        async () => {
          throw new BatchCompletionError("CUSTOM_COMPLETION_FAILED");
        },
        { retryStrategy: retryPresets.noRetry },
      ),
    );

    expect(error).toBeInstanceOf(CallbackSubmitterError);
    expect(error).not.toBeInstanceOf(BatchCompletionError);
  });

  it("keeps StepError when a waitForCondition check throws BatchCompletionError", async () => {
    const { context } = createTestDurableContext();

    const error = await catchError(
      context.waitForCondition(
        "cond",
        async () => {
          throw new BatchCompletionError("CUSTOM_COMPLETION_FAILED");
        },
        {
          initialState: 0,
          waitStrategy: () => ({ shouldContinue: false }),
        },
      ),
    );

    expect(error).toBeInstanceOf(StepError);
    expect(error).not.toBeInstanceOf(BatchCompletionError);
    expect((error as StepError).cause?.name).toBe("BatchCompletionError");
  });
});
