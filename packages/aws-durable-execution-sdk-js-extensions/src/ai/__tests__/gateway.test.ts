import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  gatewayTransport,
  LlmGatewayBudgetExceededError,
  LlmGatewayError,
  type LlmRequest,
} from "..";

interface SeenRequest {
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

interface Reply {
  status: number;
  headers?: Record<string, string>;
  body: string;
}

const requests: SeenRequest[] = [];
let reply: Reply = { status: 200, body: "{}" };
let server: Server;
let endpoint: string;

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString();
    });
    request.on("end", () => {
      requests.push({
        url: request.url ?? "",
        headers: request.headers,
        body,
      });
      response.writeHead(reply.status, {
        "content-type": "application/json",
        ...reply.headers,
      });
      response.end(reply.body);
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  endpoint = `http://127.0.0.1:${port}/gateway/gw_test/anthropic`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  requests.length = 0;
  reply = { status: 200, body: "{}" };
});

const request: LlmRequest = {
  system: "Answer only.",
  prompt: "Question?",
  maxTokens: 64,
};

function messages(body: unknown): unknown {
  return {
    type: "message",
    role: "assistant",
    content: [{ type: "text", text: "Hello" }],
    stop_reason: "end_turn",
    ...((body ?? {}) as object),
  };
}

describe("gatewayTransport", () => {
  it("posts an Anthropic Messages request and returns the text", async () => {
    reply = {
      status: 200,
      body: JSON.stringify(
        messages({
          content: [
            { type: "text", text: "Hello" },
            { type: "thinking", thinking: "hidden" },
            { type: "text", text: " world" },
          ],
        }),
      ),
    };
    const transport = gatewayTransport({
      endpoint,
      model: "claude-latest",
      bearerToken: "token",
    });

    await expect(transport(request, {})).resolves.toEqual({
      text: "Hello world",
      stopReason: "end",
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("/gateway/gw_test/anthropic/v1/messages");
    expect(JSON.parse(requests[0]?.body ?? "")).toEqual({
      model: "claude-latest",
      max_tokens: 64,
      system: "Answer only.",
      messages: [{ role: "user", content: "Question?" }],
    });
    expect(requests[0]?.headers.authorization).toBe("Bearer token");
    expect(requests[0]?.headers["anthropic-version"]).toBe("2023-06-01");
    expect(requests[0]?.headers["content-type"]).toBe("application/json");
  });

  it("uses the default model when none is set", async () => {
    reply = { status: 200, body: JSON.stringify(messages({})) };
    await gatewayTransport({ endpoint, bearerToken: "t" })(request, {});
    expect(JSON.parse(requests[0]?.body ?? "").model).toBe(
      "global.anthropic.claude-haiku-5-5",
    );
  });

  it.each([
    ["end_turn", "end"],
    ["stop_sequence", "end"],
    ["max_tokens", "max_tokens"],
    ["refusal", "refusal"],
  ])("maps the stop reason %s to %s", async (raw, mapped) => {
    reply = {
      status: 200,
      body: JSON.stringify(messages({ stop_reason: raw })),
    };
    await expect(
      gatewayTransport({ endpoint, bearerToken: "t" })(request, {}),
    ).resolves.toMatchObject({ stopReason: mapped });
  });

  it("maps a missing stop reason to missing", async () => {
    reply = {
      status: 200,
      body: JSON.stringify({ content: [{ type: "text", text: "x" }] }),
    };
    await expect(
      gatewayTransport({ endpoint, bearerToken: "t" })(request, {}),
    ).resolves.toMatchObject({ stopReason: "missing" });
  });

  it("signs with SigV4 and the supplied credentials", async () => {
    reply = { status: 200, body: JSON.stringify(messages({})) };
    const transport = gatewayTransport({
      endpoint,
      model: "claude-latest",
      region: "us-east-1",
      credentials: {
        accessKeyId: "AKID",
        secretAccessKey: "SECRET",
        sessionToken: "SESSION",
      },
    });

    await transport(request, {});

    const headers = requests[0]?.headers ?? {};
    const authorization = headers.authorization as string;
    expect(authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKID\/\d{8}\/us-east-1\/bedrock\/aws4_request,/,
    );
    expect(authorization).toContain("Signature=");
    expect(headers["x-amz-security-token"]).toBe("SESSION");
    expect(headers["x-amz-date"]).toMatch(/^\d{8}T\d{6}Z$/);
  });

  it("does not sign when headers carry an API key", async () => {
    reply = { status: 200, body: JSON.stringify(messages({})) };
    const transport = gatewayTransport({
      endpoint,
      headers: { "x-api-key": "key" },
    });

    await transport(request, {});

    expect(requests[0]?.headers.authorization).toBeUndefined();
    expect(requests[0]?.headers["x-api-key"]).toBe("key");
  });

  it("turns a spend-limit refusal into a budget error", async () => {
    reply = {
      status: 429,
      headers: {
        "x-amzn-gateway-refusal": "gateway_spending_limit_exceeded",
        "retry-after": "3600",
      },
      body: JSON.stringify({
        type: "error",
        error: {
          type: "rate_limit_error",
          message: "gateway_spending_limit_exceeded: retry after 2026-12-17",
        },
      }),
    };
    const transport = gatewayTransport({ endpoint, bearerToken: "t" });

    const error = await transport(request, {}).then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(LlmGatewayBudgetExceededError);
    expect(error).toBeInstanceOf(LlmGatewayError);
    const gatewayError = error as LlmGatewayBudgetExceededError;
    expect(gatewayError.status).toBe(429);
    expect(gatewayError.refusal).toBe("gateway_spending_limit_exceeded");
    expect(gatewayError.retryAfter).toBe(3600);
    expect(gatewayError.message).toContain("gateway_spending_limit_exceeded");
  });

  it("keeps the status and body of any other HTTP error", async () => {
    reply = { status: 500, body: "gateway failed" };
    const transport = gatewayTransport({ endpoint, bearerToken: "t" });

    const error = await transport(request, {}).then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(LlmGatewayError);
    expect(error).not.toBeInstanceOf(LlmGatewayBudgetExceededError);
    expect((error as LlmGatewayError).status).toBe(500);
    expect((error as LlmGatewayError).message).toContain("gateway failed");
  });

  it("does not follow a redirect", async () => {
    reply = { status: 302, body: "" };
    const transport = gatewayTransport({ endpoint, bearerToken: "t" });

    const error = await transport(request, {}).then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect((error as LlmGatewayError).status).toBe(302);
    expect((error as LlmGatewayError).message).toContain(
      "Redirects are not followed",
    );
  });

  it("does not sign when headers carry an authorization value", async () => {
    reply = { status: 200, body: JSON.stringify(messages({})) };
    const transport = gatewayTransport({
      endpoint,
      headers: { authorization: "Bearer header-token" },
    });

    await transport(request, {});

    expect(requests[0]?.headers.authorization).toBe("Bearer header-token");
    expect(requests[0]?.headers["x-amz-date"]).toBeUndefined();
  });

  it("fails without a Region", async () => {
    const saved = process.env.AWS_REGION;
    delete process.env.AWS_REGION;
    try {
      const base = endpoint.replace(/\/gateway\/.*$/, "");
      const transport = gatewayTransport({
        endpoint: `${base}/gateway/gw_test`,
      });

      const error = await transport(request, {}).then(
        () => undefined,
        (caught: unknown) => caught,
      );

      expect(error).toBeInstanceOf(LlmGatewayError);
      expect((error as LlmGatewayError).message).toContain("has no Region");
    } finally {
      if (saved === undefined) {
        delete process.env.AWS_REGION;
      } else {
        process.env.AWS_REGION = saved;
      }
    }
  });

  it("passes abortSignal to fetch", async () => {
    const controller = new AbortController();
    controller.abort();
    const transport = gatewayTransport({ endpoint, bearerToken: "t" });

    const error = await transport(request, {
      abortSignal: controller.signal,
    }).then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(LlmGatewayError);
    expect((error as LlmGatewayError).message).toContain(
      "could not be reached",
    );
    expect(requests).toHaveLength(0);
  });

  it("passes abortSignal on the SigV4 path", async () => {
    const controller = new AbortController();
    controller.abort();
    const transport = gatewayTransport({
      endpoint,
      region: "us-east-1",
      credentials: { accessKeyId: "AKID", secretAccessKey: "SECRET" },
    });

    const error = await transport(request, {
      abortSignal: controller.signal,
    }).then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(LlmGatewayError);
    expect((error as LlmGatewayError).message).toContain(
      "could not be reached",
    );
    expect(requests).toHaveLength(0);
  });

  it("keeps a messages path and a query on the endpoint", async () => {
    reply = { status: 200, body: JSON.stringify(messages({})) };
    const transport = gatewayTransport({
      endpoint: `${endpoint}/v1/messages/?a=hello%20world&b=2`,
      region: "us-east-1",
      credentials: { accessKeyId: "AKID", secretAccessKey: "SECRET" },
    });

    await transport(request, {});

    expect(requests[0]?.url).toBe(
      "/gateway/gw_test/anthropic/v1/messages?a=hello%20world&b=2",
    );
    expect(requests[0]?.headers.authorization).toContain(
      "/us-east-1/bedrock/aws4_request",
    );
  });

  it("rejects an endpoint with credentials", () => {
    expect(() =>
      gatewayTransport({
        endpoint: "https://user:secret@example.com/gateway/gw/anthropic",
      }),
    ).toThrow(/must not contain credentials/);
  });
});
