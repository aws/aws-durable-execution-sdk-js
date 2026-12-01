import { once, sdkLoadError } from "./aws-sdk";
import type {
  BedrockConfig,
  BedrockConverseClient,
  LlmTransport,
} from "./types";

/**
 * The model that `ask` uses when the caller sets none: Claude Haiku 5.5 on
 * Amazon Bedrock, through its global inference profile.
 *
 * Bedrock has no alias that follows the newest model of a family. So this
 * value is pinned, and a later release of this package moves it to a newer
 * model. Set `modelId` in {@link bedrockTransport} to keep one model.
 *
 * @public
 *
 * @experimental This constant is experimental and may be changed or removed in future releases.
 */
export const DEFAULT_LLM_MODEL_ID = "global.anthropic.claude-haiku-5-5";

type BedrockRuntime = typeof import("@aws-sdk/client-bedrock-runtime");

/**
 * Loads `@aws-sdk/client-bedrock-runtime`, an optional peer dependency, on
 * first use. A failed load is not cached, so a later call tries again.
 *
 * The `.catch` sits directly on the `import()`, so a bundler such as esbuild
 * leaves a missing package to run time instead of failing the build. So
 * `decider()` works without the package, and `ask` fails with a clear message.
 */
const loadBedrockRuntime = once(
  (): Promise<BedrockRuntime> =>
    import("@aws-sdk/client-bedrock-runtime").catch(
      sdkLoadError("@aws-sdk/client-bedrock-runtime", "llm()"),
    ),
);

/** Converse stop reasons that end a complete reply. */
const COMPLETE_STOP_REASONS: ReadonlySet<string> = new Set([
  "end_turn",
  "stop_sequence",
]);

/**
 * Returns a transport that sends each `ask` request to a model on Amazon
 * Bedrock, through the Converse API. `llm()` uses it when the config sets no
 * `transport`.
 *
 * @remarks
 * The function's role needs `bedrock:InvokeModel` on the model, and on the
 * inference profile when the model ID names one. A guardrail also needs
 * `bedrock:ApplyGuardrail`. The `@aws-sdk/client-bedrock-runtime` package
 * loads on the first request.
 *
 * Converse's `end_turn` and `stop_sequence` become `"end"`. Every other stop
 * reason passes through as Converse sent it, and a reply with none becomes
 * `"missing"`.
 *
 * ```typescript
 * const model = llm({
 *   transport: bedrockTransport({ modelId: "global.anthropic.claude-sonnet-5-5" }),
 * });
 * ```
 *
 * @param config - The model. Every field has a default.
 *
 * @public
 *
 * @experimental This function is experimental and may be changed or removed in future releases.
 */
export function bedrockTransport(config: BedrockConfig = {}): LlmTransport {
  let client: Promise<BedrockConverseClient> | undefined;
  const getClient = (): Promise<BedrockConverseClient> => {
    if (config.client) {
      return Promise.resolve(config.client);
    }
    client ??= loadBedrockRuntime().then(
      ({ BedrockRuntimeClient }) =>
        new BedrockRuntimeClient({}) as unknown as BedrockConverseClient,
    );
    return client;
  };

  return async ({ system, prompt, maxTokens }, { abortSignal }) => {
    const { ConverseCommand } = await loadBedrockRuntime();
    const command = new ConverseCommand({
      modelId: config.modelId ?? DEFAULT_LLM_MODEL_ID,
      system: [
        { text: config.system ? `${system}\n\n${config.system}` : system },
      ],
      messages: [{ role: "user", content: [{ text: prompt }] }],
      inferenceConfig: {
        maxTokens,
        // Newer models reject a temperature. So it is sent only when set.
        ...(config.temperature !== undefined && {
          temperature: config.temperature,
        }),
      },
      ...(config.guardrail && {
        guardrailConfig: {
          guardrailIdentifier: config.guardrail.identifier,
          guardrailVersion: config.guardrail.version,
        },
      }),
    });
    const response = (await (
      await getClient()
    ).send(command, {
      abortSignal,
    })) as {
      output?: { message?: { content?: { text?: string }[] } };
      stopReason?: string;
    };
    const { stopReason } = response;
    return {
      text: (response.output?.message?.content ?? [])
        .map((block) => block.text ?? "")
        .join(""),
      // A reply with no stop reason is not known to be complete.
      stopReason:
        stopReason !== undefined && COMPLETE_STOP_REASONS.has(stopReason)
          ? "end"
          : (stopReason ?? "missing"),
    };
  };
}
