import {
  createRetryStrategy,
  DurableContext,
  JitterStrategy,
  withDurableExecution,
} from "@aws/durable-execution-sdk-js";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { ExampleConfig } from "../../../types";

export const config: ExampleConfig = {
  name: "Step On Pause",
  description:
    "A step pauses the execution after its second failed attempt. Its onPause hook sends the " +
    "execution ARN to an SQS queue, and a consumer of the queue resumes the execution later.",
  // localOnly: the test resumes the execution with LocalDurableTestRunner.resumeExecution().
  // CloudDurableTestRunner does not implement it. The generated function role also has no
  // lambda:PauseDurableExecution or sqs:SendMessage permission.
  localOnly: true,
};

const sqs = new SQSClient({});

export const handler = withDurableExecution(
  async (_event: unknown, context: DurableContext) => {
    return await context.step(
      "call-payment-service",
      async ({ attempt }) => {
        // Stands in for a downstream service that recovers before the third attempt.
        if (attempt < 3) {
          throw new Error(`Payment service unavailable (attempt ${attempt})`);
        }
        return "payment accepted";
      },
      {
        retryStrategy: createRetryStrategy({
          maxAttempts: 6,
          initialDelay: { seconds: 30 },
          backoffRate: 1,
          jitter: JitterStrategy.NONE,
          // The execution role needs lambda:PauseDurableExecution on this function's
          // durable executions.
          pauseEvery: 2,
        }),
        // Runs at most once per pause. The execution role needs sqs:SendMessage on the
        // queue. A consumer of the queue calls ResumeDurableExecution with the ARN.
        onPause: async ({ durableExecutionArn, stepName, attempt, error }) => {
          await sqs.send(
            new SendMessageCommand({
              QueueUrl: process.env.PAUSED_QUEUE_URL,
              MessageBody: JSON.stringify({
                durableExecutionArn,
                stepName,
                attempt,
                error: error.message,
              }),
            }),
          );
        },
      },
    );
  },
);
