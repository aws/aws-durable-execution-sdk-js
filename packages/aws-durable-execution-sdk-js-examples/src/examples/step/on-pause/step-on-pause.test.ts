import { vi, type Mock } from "vitest";
import {
  OperationStatus,
  WaitingOperationStatus,
} from "@aws/durable-execution-sdk-js-testing";
import { handler } from "./step-on-pause";
import { createTests } from "../../../utils/test-helper";

var mockSend: Mock;
vi.mock("@aws-sdk/client-sqs", () => ({
  // biome-ignore lint/complexity/useArrowFunction: the code calls this mock with `new`, and Vitest cannot construct an arrow function.
  SQSClient: vi.fn().mockImplementation(function () {
    mockSend = vi.fn().mockResolvedValue({});
    return { send: mockSend };
  }),
  // biome-ignore lint/complexity/useArrowFunction: the code calls this mock with `new`, and Vitest cannot construct an arrow function.
  SendMessageCommand: vi.fn().mockImplementation(function (input) {
    return input;
  }),
}));

createTests({
  handler,
  tests: (runner, { assertEventSignatures }) => {
    it("sends the execution ARN to the queue once per pause and succeeds after resume", async () => {
      const executionPromise = runner.run();

      const step = runner.getOperation("call-payment-service");
      await step.waitForData(WaitingOperationStatus.STARTED);

      // The second attempt fails, the step pauses the execution and the hook sends a message.
      await vi.waitFor(() => expect(mockSend).toHaveBeenCalledTimes(1), {
        timeout: 60000,
      });
      const message = JSON.parse(mockSend.mock.calls[0][0].MessageBody);
      expect(message).toEqual({
        durableExecutionArn: expect.any(String),
        stepName: "call-payment-service",
        attempt: 2,
        error: "Payment service unavailable (attempt 2)",
      });

      await runner.resumeExecution();
      const execution = await executionPromise;

      expect(execution.getResult()).toBe("payment accepted");
      expect(step.getStatus()).toBe(OperationStatus.SUCCEEDED);
      expect(mockSend).toHaveBeenCalledTimes(1);

      assertEventSignatures(execution);
    });
  },
});
