import {
  DurableContext,
  withDurableExecution,
} from "@aws/durable-execution-sdk-js";
import {
  type DeciderTransport,
  decider,
  fallbackTransport,
} from "@aws/durable-execution-sdk-js-extensions/ai";
import { ExampleConfig } from "../../../types";

export const config: ExampleConfig = {
  name: "Decider Fallback Transport",
  description:
    "Tries a local decision model first, then an external model when the local top option score is below minScore",
};

/** A local model that is not sure enough for the caller's threshold. */
const localModel: DeciderTransport = async () => ({
  model: "local",
  answers: {
    answer: {
      type: "choice",
      choice: "returns",
      probabilities: { returns: 0.55, billing: 0.45 },
      confidence: 0.1,
    },
  },
});

/** An external model that answers with a high top option score. */
const externalModel: DeciderTransport = async (request) => {
  const billing = String(request.state).toLowerCase().includes("billing");
  const choice = billing ? "billing" : "returns";
  return {
    model: "external",
    answers: {
      answer: {
        type: "choice",
        choice,
        probabilities: billing
          ? { returns: 0.05, billing: 0.95 }
          : { returns: 0.95, billing: 0.05 },
        confidence: 0.9,
      },
    },
  };
};

// The primary and fallback calls share one decider step. A replay returns
// the fallback answer from the checkpoint and calls neither model again.
const decide = decider({
  transport: fallbackTransport({
    primary: localModel,
    fallback: externalModel,
    minScore: 0.8,
  }),
});

export const handler = withDurableExecution(
  async (event: { ticket: string }, context: DurableContext) => {
    const team = await decide.classify(
      context,
      "Which team should handle the ticket?",
      ["returns", "billing"],
      event.ticket,
    );
    return { team };
  },
);
