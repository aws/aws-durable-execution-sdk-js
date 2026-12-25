import {
  DurableContext,
  withDurableExecution,
} from "@aws/durable-execution-sdk-js";
import {
  type LlmTransport,
  llm,
} from "@aws/durable-execution-sdk-js-extensions/ai";
import { ExampleConfig } from "../../../types";

export const config: ExampleConfig = {
  name: "LLM Custom Transport",
  description:
    "Summarizes a support ticket with llm() ask, through a custom transport",
};

/**
 * A transport is the function that sends one request to a large language
 * model and returns its reply. A real one calls a model that is not on Amazon
 * Bedrock, such as a vLLM server or a SageMaker endpoint.
 *
 * `ask` builds `request.system` and `request.prompt`. The prompt holds the
 * question, and the input inside `<input>` tags. This transport answers
 * without a model, so the example runs anywhere: it returns the first
 * sentence of the input. It returns `stopReason: "end"` for a complete reply.
 */
const firstSentence: LlmTransport = async (request) => {
  const input = /<input>\n([\s\S]*)\n<\/input>/.exec(request.prompt)?.[1] ?? "";
  const sentence = input.split(/(?<=[.!?])\s/)[0] ?? "";
  return { text: sentence.trim(), stopReason: "end" };
};

const model = llm({ transport: firstSentence, maxTokens: 256 });

export const handler = withDurableExecution(
  async (event: { ticket: string }, context: DurableContext) => {
    // The call is one durable step. A replay returns the checkpointed reply
    // and does not call the transport again.
    const summary = await model.ask(
      context,
      "Summarize the ticket in one sentence.",
      event.ticket,
    );
    return { summary };
  },
);
