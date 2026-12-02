import {
  ExecutionStatus,
  OperationStatus,
  OperationType,
} from "@aws/durable-execution-sdk-js-testing";
import { createTests } from "../../../utils/test-helper";
import { handler } from "./llm-custom-transport";

createTests({
  handler,
  tests: (runner, { assertEventSignatures }) => {
    it("answers ask in one step through the transport", async () => {
      const execution = await runner.run({
        payload: {
          ticket: "My invoice was charged twice. Please refund one of them.",
        },
      });

      expect(execution.getStatus()).toBe(ExecutionStatus.SUCCEEDED);
      expect(execution.getResult()).toEqual({
        summary: "My invoice was charged twice.",
      });

      const operations = execution.getOperations();
      expect(operations.map((operation) => operation.getName())).toEqual([
        "llm.ask",
      ]);
      expect(operations[0].getType()).toBe(OperationType.STEP);
      expect(operations[0].getStatus()).toBe(OperationStatus.SUCCEEDED);
      expect(operations[0].getSubType()).toBe("LlmAsk");

      assertEventSignatures(execution);
    });
  },
});
