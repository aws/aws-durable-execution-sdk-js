import {
  DurableContext,
  retryPresets,
  withDurableExecution,
} from "@aws/durable-execution-sdk-js";
import { ExampleConfig } from "../../../types";

export const config: ExampleConfig = {
  name: "Step Default Retry Strategy",
  description:
    "Disables retries by default and lets one step opt back into retrying",
};

export const handler = withDurableExecution(
  async (_event: unknown, context: DurableContext) => {
    let defaultFailure = "not-run";
    try {
      await context.step("no-retry-by-default", async (stepContext) => {
        throw new Error(`failed attempt ${stepContext.attempt}`);
      });
    } catch {
      defaultFailure = "failed-without-retry";
    }

    const attempts = await context.step(
      "retry-override",
      async (stepContext) => {
        if (stepContext.attempt === 1) {
          throw new Error("try again");
        }
        return stepContext.attempt;
      },
      {
        retryStrategy: (_error, attemptCount) => ({
          shouldRetry: attemptCount < 2,
        }),
      },
    );

    return { defaultFailure, attempts };
  },
  { defaultRetryStrategy: retryPresets.noRetry },
);
