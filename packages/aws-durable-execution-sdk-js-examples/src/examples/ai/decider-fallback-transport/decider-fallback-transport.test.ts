import {
  ExecutionStatus,
  OperationStatus,
  OperationType,
} from "@aws/durable-execution-sdk-js-testing";
import { createTests } from "../../../utils/test-helper";
import { handler } from "./decider-fallback-transport";

createTests({
  handler,
  tests: (runner, { assertEventSignatures }) => {
    it("uses the fallback answer in one decider step", async () => {
      const execution = await runner.run({
        payload: {
          ticket: "My billing invoice is failing.",
        },
      });

      expect(execution.getStatus()).toBe(ExecutionStatus.SUCCEEDED);
      expect(execution.getResult()).toEqual({ team: "billing" });

      const operations = execution.getOperations();
      expect(operations.map((operation) => operation.getName())).toEqual([
        "decider.classify",
      ]);
      expect(operations[0].getType()).toBe(OperationType.STEP);
      expect(operations[0].getStatus()).toBe(OperationStatus.SUCCEEDED);
      expect(operations[0].getSubType()).toBe("DeciderClassify");

      assertEventSignatures(execution);
    });
  },
});
