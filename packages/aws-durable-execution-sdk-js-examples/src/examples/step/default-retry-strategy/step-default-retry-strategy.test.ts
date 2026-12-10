import {
  OperationStatus,
  OperationType,
} from "@aws/durable-execution-sdk-js-testing";
import { handler } from "./step-default-retry-strategy";
import { createTests } from "../../../utils/test-helper";

createTests({
  handler,
  tests: (runner, { assertEventSignatures }) => {
    it("uses no retries by default and lets a step opt in", async () => {
      const execution = await runner.run();

      expect(execution.getResult()).toEqual({
        defaultFailure: "failed-without-retry",
        attempts: 2,
      });

      const defaultStep = runner.getOperation("no-retry-by-default");
      expect(defaultStep.getType()).toBe(OperationType.STEP);
      expect(defaultStep.getStatus()).toBe(OperationStatus.FAILED);

      const overrideStep = runner.getOperation("retry-override");
      expect(overrideStep.getType()).toBe(OperationType.STEP);
      expect(overrideStep.getStatus()).toBe(OperationStatus.SUCCEEDED);
      expect(overrideStep.getStepDetails()?.result).toBe(2);

      assertEventSignatures(execution);
    });
  },
});
