import { once, sdkLoadError } from "./aws-sdk";
import { DEFAULT_LLM_MODEL_ID } from "./bedrock";
import {
  AiError,
  LlmGatewayBudgetExceededError,
  LlmGatewayError,
} from "./errors";
import { causeChain } from "./shared";
import type {
  GatewayConfig,
  GatewayCredentialProvider,
  LlmTransport,
} from "./types";

const ANTHROPIC_VERSION = "2023-06-01";

/** Anthropic stop reasons that end a complete reply. */
const COMPLETE_STOP_REASONS: ReadonlySet<string> = new Set([
  "end_turn",
  "stop_sequence",
]);

const loadCredentialProviders = once(
  (): Promise<typeof import("@aws-sdk/credential-providers")> =>
    import("@aws-sdk/credential-providers").catch(
      sdkLoadError("@aws-sdk/credential-providers", "gatewayTransport()"),
    ),
);

const loadSignatureV4 = once(
  (): Promise<typeof import("@smithy/signature-v4")> =>
    import("@smithy/signature-v4").catch(
      sdkLoadError("@smithy/signature-v4", "gatewayTransport()"),
    ),
);

const loadSha256 = once(
  (): Promise<typeof import("@aws-crypto/sha256-js")> =>
    import("@aws-crypto/sha256-js").catch(
      sdkLoadError("@aws-crypto/sha256-js", "gatewayTransport()"),
    ),
);

/** The cause's type, and the first system error code in its chain. */
function reason(cause: unknown): string {
  const name = (cause as { name?: unknown } | null)?.name;
  const code = causeChain(cause)
    .map((link) => (link as { code?: unknown } | null)?.code)
    .find(
      (value): value is string =>
        typeof value === "string" && /^[A-Z][A-Z0-9_]*$/.test(value),
    );
  return [typeof name === "string" ? name : "Error", code]
    .filter(Boolean)
    .join(", ");
}

/** Parses the gateway's Anthropic base URL. */
function parseEndpoint(endpoint: string): URL {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new TypeError(
      "The gateway endpoint must be an absolute http: or https: URL.",
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError(
      "The gateway endpoint must be an absolute http: or https: URL.",
    );
  }
  if (url.username || url.password) {
    // fetch() refuses such a URL, and its error repeats the password.
    throw new TypeError(
      "The gateway endpoint must not contain credentials. Pass them in headers or bearerToken instead.",
    );
  }
  return url;
}

/** The Region in a `bedrock-runtime.<region>.amazonaws.com` host. */
function hostRegion(url: URL): string | undefined {
  return /^bedrock-runtime\.([a-z0-9-]+)\./.exec(url.hostname)?.[1];
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  return Object.keys(headers).some((key) => key.toLowerCase() === name);
}

function removeHeader(headers: Record<string, string>, name: string): void {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name) {
      delete headers[key];
    }
  }
}

function queryOf(url: URL): Record<string, string[]> {
  const query: Record<string, string[]> = {};
  for (const [key, value] of url.searchParams) {
    const values = query[key] ?? [];
    values.push(value);
    query[key] = values;
  }
  return query;
}

function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) {
    return undefined;
  }
  const seconds = Number(value);
  return Number.isFinite(seconds) ? seconds : undefined;
}

async function defaultCredentials(): Promise<GatewayCredentialProvider> {
  const { fromNodeProviderChain } = await loadCredentialProviders();
  const provider = fromNodeProviderChain();
  return async () => {
    const credentials = await provider();
    return {
      accessKeyId: credentials.accessKeyId,
      secretAccessKey: credentials.secretAccessKey,
      sessionToken: credentials.sessionToken,
    };
  };
}

/**
 * Signs a request for the gateway with SigV4, using the AWS SDK credential
 * chain. `@aws-sdk/credential-providers`, `@smithy/signature-v4`, and
 * `@aws-crypto/sha256-js` load on the first signed request.
 */
async function signedFetch(
  url: URL,
  body: string,
  headers: Record<string, string>,
  credentials: GatewayCredentialProvider,
  region: string,
  abortSignal: AbortSignal | undefined,
): Promise<Response> {
  const [{ SignatureV4 }, { Sha256 }] = await Promise.all([
    loadSignatureV4(),
    loadSha256(),
  ]);
  const signer = new SignatureV4({
    credentials,
    region,
    service: "bedrock",
    sha256: Sha256,
  });
  const signed = await signer.sign({
    method: "POST",
    protocol: url.protocol,
    hostname: url.hostname,
    port: url.port === "" ? undefined : Number(url.port),
    path: url.pathname,
    query: queryOf(url),
    headers: { ...headers, host: url.host },
    body,
  });
  return fetch(url.href, {
    method: "POST",
    headers: signed.headers,
    body,
    signal: abortSignal,
    // A redirect would send the signed headers to another server.
    redirect: "manual",
  });
}

/**
 * Returns a transport that sends each `ask` request to a model through
 * Amazon Bedrock Gateway, using the Anthropic Messages API.
 *
 * @remarks
 * `endpoint` is the gateway's Anthropic base URL:
 * `https://bedrock-runtime.<region>.amazonaws.com/gateway/<gatewayId>/anthropic`.
 * The transport appends `/v1/messages`. The gateway must have an active
 * policy that serves `model` on Messages. Use a model name from the
 * gateway's `GET .../anthropic/v1/models` list, such as an alias. A system
 * inference profile ID, including the default, needs
 * `allow_provider_model_passthrough: true` in the gateway's policy. A bare
 * model ID is refused.
 *
 * By default the transport signs each request with SigV4 for the `bedrock`
 * service, using the AWS SDK credential chain, and the function's Region. Set
 * `region` when the endpoint does not name it. The function's role needs
 * `bedrock:InvokeModel` on the gateway and on the model, and
 * `bedrock:ListGatewayModels` to list models.
 *
 * Set `bearerToken` for an Amazon Bedrock API key or an identity-provider
 * token, or pass the same credential in `headers` as `authorization` or
 * `x-api-key`. The transport then does not sign the request. A gateway takes
 * one credential: do not set a bearer header and an AWS SDK credential at
 * once.
 *
 * Anthropic's `end_turn` and `stop_sequence` become `"end"`, and
 * `max_tokens` becomes `"max_tokens"`. Every other stop reason passes
 * through, and a reply with none becomes `"missing"`.
 *
 * A gateway spend or rate limit refusal is HTTP 429 with
 * `x-amzn-gateway-refusal: gateway_spending_limit_exceeded`. The transport
 * turns it into {@link LlmGatewayBudgetExceededError}. The default retry
 * strategy retries it, and the limit stays used up until it refills, so set a
 * `retryStrategy` on `llm()` that stops on it. Other HTTP errors become
 * {@link LlmGatewayError}. Set `retryStrategy` to change this behavior.
 *
 * The transport does not follow redirects and does not check its arguments.
 * The gateway rejects a request it cannot serve. This transport does not
 * support streaming.
 *
 * ```typescript
 * const model = llm({
 *   transport: gatewayTransport({
 *     endpoint:
 *       "https://bedrock-runtime.us-east-1.amazonaws.com/gateway/gw_EXAMPLE/anthropic",
 *     model: "claude-latest",
 *   }),
 * });
 * ```
 *
 * @param config - The endpoint, the model, and the credentials.
 *
 * @public
 *
 * @experimental This function is experimental and may be changed or removed in future releases.
 */
export function gatewayTransport(config: GatewayConfig): LlmTransport {
  const url = parseEndpoint(config.endpoint);
  const basePath = url.pathname.replace(/\/+$/, "");
  url.pathname = basePath.endsWith("/v1/messages")
    ? basePath
    : `${basePath}/v1/messages`;
  // Errors are checkpointed, so they name the endpoint without its query.
  const where = `${url.origin}${url.pathname}`;
  const model = config.model ?? DEFAULT_LLM_MODEL_ID;
  const region =
    config.region ?? hostRegion(url) ?? process.env.AWS_REGION ?? undefined;

  const headers: Record<string, string> = {
    "content-type": "application/json",
    "anthropic-version": ANTHROPIC_VERSION,
    ...config.headers,
  };
  if (config.bearerToken !== undefined) {
    removeHeader(headers, "authorization");
    headers.authorization = `Bearer ${config.bearerToken}`;
  }
  // The gateway takes exactly one credential. A bearer header means the
  // caller supplies the credential, so SigV4 is skipped.
  const useSigV4 =
    config.bearerToken === undefined &&
    !hasHeader(headers, "authorization") &&
    !hasHeader(headers, "x-api-key");

  let provider: Promise<GatewayCredentialProvider> | undefined;
  const getCredentials = (): Promise<GatewayCredentialProvider> => {
    if (provider !== undefined) {
      return provider;
    }
    const configured = config.credentials;
    provider = configured
      ? Promise.resolve(
          typeof configured === "function"
            ? configured
            : async () => configured,
        )
      : defaultCredentials();
    return provider;
  };

  return async ({ system, prompt, maxTokens }, { abortSignal }) => {
    const body = JSON.stringify({
      model,
      max_tokens: maxTokens,
      system,
      messages: [{ role: "user", content: prompt }],
    });
    let response: Response;
    try {
      if (!useSigV4) {
        response = await fetch(url.href, {
          method: "POST",
          headers,
          body,
          signal: abortSignal,
          redirect: "manual",
        });
      } else {
        if (region === undefined) {
          throw new LlmGatewayError(
            `The gateway at ${where} has no Region. Set region, or use an endpoint that names it.`,
          );
        }
        response = await signedFetch(
          url,
          body,
          headers,
          await getCredentials(),
          region,
          abortSignal,
        );
      }
    } catch (cause) {
      if (cause instanceof AiError) {
        throw cause;
      }
      throw new LlmGatewayError(
        `The gateway at ${where} could not be reached (${reason(cause)}).`,
        { cause },
      );
    }
    if (response.status >= 300 && response.status < 400) {
      throw new LlmGatewayError(
        `The gateway at ${where} answered HTTP ${response.status}. Redirects are not followed.`,
        { status: response.status },
      );
    }
    if (!response.ok) {
      const text = (await response.text().catch(() => "")).slice(0, 200);
      const refusal =
        response.headers.get("x-amzn-gateway-refusal") ?? undefined;
      const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
      const fields = {
        status: response.status,
        refusal,
        retryAfter,
      };
      if (
        response.status === 429 &&
        refusal === "gateway_spending_limit_exceeded"
      ) {
        throw new LlmGatewayBudgetExceededError(
          `The gateway at ${where} refused the request because a spend or rate limit is used up: ${text}`,
          fields,
        );
      }
      throw new LlmGatewayError(
        `The gateway at ${where} answered HTTP ${response.status}: ${text}`,
        fields,
      );
    }
    let text: string;
    try {
      text = await response.text();
    } catch (cause) {
      throw new LlmGatewayError(
        `The gateway at ${where} answered HTTP ${response.status}, but its reply could not be read (${reason(cause)}).`,
        { cause },
      );
    }
    let reply: unknown;
    try {
      reply = JSON.parse(text);
    } catch (cause) {
      throw new LlmGatewayError(
        `The gateway at ${where} answered HTTP ${response.status}, but its reply is not JSON.`,
        { cause },
      );
    }
    const message = reply as {
      content?: { type?: string; text?: string }[];
      stop_reason?: string;
    } | null;
    const stopReason = message?.stop_reason;
    return {
      text: (message?.content ?? [])
        .map((block) => (block.type === "text" ? (block.text ?? "") : ""))
        .join(""),
      stopReason:
        stopReason === undefined
          ? "missing"
          : COMPLETE_STOP_REASONS.has(stopReason)
            ? "end"
            : stopReason === "max_tokens"
              ? "max_tokens"
              : stopReason,
    };
  };
}
