import { once, sdkLoadError } from "./aws-sdk";
import type { BedrockConfig, BedrockConverseClient, LlmReply } from "./types";

/**
 * The model that `ask` uses when the caller sets none: Claude Haiku 5.5 on
 * Amazon Bedrock, through its global inference profile.
 *
 * Bedrock has no alias that follows the newest model of a family. So this
 * value is pinned, and a later release of this package moves it to a newer
 * model. Set `destination.bedrock.modelId` in the `llm()` config to keep one
 * model.
 *
 * @public
 *
 * @experimental This constant is experimental and may be changed or removed in future releases.
 */
export const DEFAULT_LLM_MODEL_ID = "global.anthropic.claude-haiku-5-5";

/** The reply limit of `ask` when the caller sets none. */
export const DEFAULT_ASK_MAX_TOKENS = 1024;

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

/** Stop reasons that end a complete reply. */
const COMPLETE_STOP_REASONS: ReadonlySet<string> = new Set([
  "end_turn",
  "stop_sequence",
]);

/** Returns the defined fields of a per-call override. */
function defined<T extends object>(value: T | undefined): Partial<T> {
  return Object.fromEntries(
    Object.entries(value ?? {}).filter(([, field]) => field !== undefined),
  ) as Partial<T>;
}

/** Sends Converse requests. The client is created on first use. */
export class BedrockConverse {
  private clientPromise: Promise<BedrockConverseClient> | undefined;

  constructor(private readonly config: BedrockConfig) {}

  private client(): Promise<BedrockConverseClient> {
    if (this.config.client) {
      return Promise.resolve(this.config.client);
    }
    this.clientPromise ??= loadBedrockRuntime().then(
      ({ BedrockRuntimeClient }) =>
        new BedrockRuntimeClient({}) as unknown as BedrockConverseClient,
    );
    return this.clientPromise;
  }

  /**
   * Sends one Converse request. The config's `system` follows the given
   * system prompt. Converse's complete stop reasons become `"end"`.
   */
  async send(
    system: string,
    prompt: string,
    override: Partial<BedrockConfig> | undefined,
    signal: AbortSignal | undefined,
  ): Promise<LlmReply> {
    const { ConverseCommand } = await loadBedrockRuntime();
    const merged = { ...this.config, ...defined(override) };
    const command = new ConverseCommand({
      modelId: merged.modelId ?? DEFAULT_LLM_MODEL_ID,
      system: [
        { text: merged.system ? `${system}\n\n${merged.system}` : system },
      ],
      messages: [{ role: "user", content: [{ text: prompt }] }],
      inferenceConfig: {
        maxTokens: merged.maxTokens ?? DEFAULT_ASK_MAX_TOKENS,
        // Newer models reject a temperature. So it is sent only when set.
        ...(merged.temperature !== undefined && {
          temperature: merged.temperature,
        }),
      },
      ...(merged.guardrail && {
        guardrailConfig: {
          guardrailIdentifier: merged.guardrail.identifier,
          guardrailVersion: merged.guardrail.version,
        },
      }),
    });
    const client = await this.client();
    const response = (await client.send(command, {
      abortSignal: signal,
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
  }
}
