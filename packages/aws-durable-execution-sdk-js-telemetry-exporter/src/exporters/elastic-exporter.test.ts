import { vi, describe, it, expect, beforeEach, type Mock } from "vitest";
import { inspect } from "node:util";
import { ElasticExporter } from "./elastic-exporter";
import { makeRecord } from "../test-utils/make-record";

const ARN = "arn:aws:lambda:us-east-1:123456789012:function:fn:$LATEST";

beforeEach(() => {
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    status: 201,
    statusText: "Created",
    text: async () => "",
  });
});

describe("ElasticExporter", () => {
  it("defaults to the apiKey auth, default index and 10 MB record limit", async () => {
    const exporter = new ElasticExporter({
      endpoint: "https://es.example.com/",
      apiKey: "abc123",
    });

    expect(exporter.maxRecordSizeBytes).toBe(10_000_000);
    await exporter.export(makeRecord());

    const [url, init] = (global.fetch as Mock).mock.calls[0];
    expect(url).toBe(
      `https://es.example.com/durable-execution-telemetry/_doc/${encodeURIComponent(ARN)}`,
    );
    expect(init.method).toBe("PUT");
    expect(init.headers.get("Authorization")).toBe("ApiKey abc123");
    expect(init.headers.get("Content-Type")).toBe("application/json");
    expect(JSON.parse(init.body).executionArn).toBe(ARN);
  });

  it("uses a custom index and record size", async () => {
    const exporter = new ElasticExporter({
      endpoint: "https://es.example.com",
      apiKey: "k",
      indexName: "custom-index",
      maxRecordSizeBytes: 1234,
    });

    expect(exporter.maxRecordSizeBytes).toBe(1234);
    await exporter.export(makeRecord());

    const [url] = (global.fetch as Mock).mock.calls[0];
    expect(url).toBe(
      `https://es.example.com/custom-index/_doc/${encodeURIComponent(ARN)}`,
    );
  });

  it("sends a Basic header when auth is basic", async () => {
    const exporter = new ElasticExporter({
      endpoint: "https://es.example.com",
      auth: "basic",
      username: "elastic",
      password: "secret",
    });

    await exporter.export(makeRecord());

    const [, init] = (global.fetch as Mock).mock.calls[0];
    expect(init.headers.get("Authorization")).toBe(
      "Basic " + btoa("elastic:secret"),
    );
  });

  it("does not expose the API key to JSON.stringify or util.inspect", async () => {
    const apiKey = "super-secret-api-key";
    const exporter = new ElasticExporter({
      endpoint: "https://es.example.com",
      apiKey,
    });

    expect(JSON.stringify(exporter)).not.toContain(apiKey);
    expect(inspect(exporter)).not.toContain(apiKey);

    await exporter.export(makeRecord());
    const [, init] = (global.fetch as Mock).mock.calls[0];
    expect(init.headers.get("Authorization")).toBe(`ApiKey ${apiKey}`);
  });

  it("does not expose the basic password to JSON.stringify or util.inspect", async () => {
    const password = "super-secret-password";
    const exporter = new ElasticExporter({
      endpoint: "https://es.example.com",
      auth: "basic",
      username: "elastic",
      password,
    });

    const encoded = Buffer.from(`elastic:${password}`, "utf8").toString(
      "base64",
    );
    expect(JSON.stringify(exporter)).not.toContain(password);
    expect(JSON.stringify(exporter)).not.toContain(encoded);
    expect(inspect(exporter)).not.toContain(password);
    expect(inspect(exporter)).not.toContain(encoded);

    await exporter.export(makeRecord());
    const [, init] = (global.fetch as Mock).mock.calls[0];
    expect(init.headers.get("Authorization")).toBe(`Basic ${encoded}`);
  });

  it.each([
    { password: "p£", encoded: "ZWxhc3RpYzpwwqM=" },
    { password: "密", encoded: "ZWxhc3RpYzrlr4Y=" },
  ])(
    "encodes a non-ASCII basic-auth password as UTF-8: $password",
    async ({ password, encoded }) => {
      const exporter = new ElasticExporter({
        endpoint: "https://es.example.com",
        auth: "basic",
        username: "elastic",
        password,
      });

      await exporter.export(makeRecord());

      const [, init] = (global.fetch as Mock).mock.calls[0];
      expect(init.headers.get("Authorization")).toBe(`Basic ${encoded}`);
    },
  );

  it("throws when apiKey auth has no apiKey", () => {
    expect(() => new ElasticExporter({ endpoint: "https://es" })).toThrow(
      /requires apiKey/,
    );
  });

  it.each([
    { username: undefined, password: "p" },
    { username: "u", password: undefined },
  ])("throws when basic auth is missing a credential %o", (creds) => {
    expect(
      () =>
        new ElasticExporter({
          endpoint: "https://es",
          auth: "basic",
          ...creds,
        }),
    ).toThrow(/requires username and password/);
  });

  it("accepts any 2xx response", async () => {
    (global.fetch as Mock).mockResolvedValue({
      ok: true,
      status: 202,
      statusText: "Accepted",
      text: async () => "",
    });
    const exporter = new ElasticExporter({
      endpoint: "https://es",
      apiKey: "k",
    });

    await expect(exporter.export(makeRecord())).resolves.toBeUndefined();
  });

  it("throws with status and body capped at 500 chars on a non-2xx response", async () => {
    (global.fetch as Mock).mockResolvedValue({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
      text: async () => "x".repeat(600),
    });
    const exporter = new ElasticExporter({
      endpoint: "https://es",
      apiKey: "k",
    });

    const error = await exporter.export(makeRecord()).catch((e) => e);
    expect(error.message).toBe(
      `Elastic index failed: 401 Unauthorized — ${"x".repeat(500)}`,
    );
  });

  it("omits the detail when the error body is empty or unreadable", async () => {
    (global.fetch as Mock).mockResolvedValue({
      ok: false,
      status: 500,
      statusText: "Server Error",
      text: async () => {
        throw new Error("boom");
      },
    });
    const exporter = new ElasticExporter({
      endpoint: "https://es",
      apiKey: "k",
    });

    await expect(exporter.export(makeRecord())).rejects.toThrow(
      /^Elastic index failed: 500 Server Error$/,
    );
  });

  it.each(["SEC\nRETKEY", "SEC\u0000RETKEY"])(
    "hides an invalid API key in the header error: %j",
    async (apiKey) => {
      const exporter = new ElasticExporter({
        endpoint: "https://es.example.com",
        apiKey,
      });

      const error = await exporter.export(makeRecord()).catch((e) => e);

      expect(error).toBeInstanceOf(Error);
      expect(error.message).toBe(
        "Elastic request could not be built: the Authorization header value is not valid in an HTTP header",
      );
      expect(error.cause).toBeUndefined();
      for (const text of [String(error), error.stack, inspect(error)]) {
        expect(text).not.toContain("RETKEY");
      }
      expect(global.fetch).not.toHaveBeenCalled();
    },
  );

  it("sends a basic password containing a newline base64-encoded", async () => {
    const exporter = new ElasticExporter({
      endpoint: "https://es.example.com",
      auth: "basic",
      username: "elastic",
      password: "SEC\nRETKEY",
    });

    await exporter.export(makeRecord());

    const [, init] = (global.fetch as Mock).mock.calls[0];
    expect(init.headers.get("Authorization")).toBe(
      `Basic ${Buffer.from("elastic:SEC\nRETKEY", "utf8").toString("base64")}`,
    );
  });

  it("propagates network errors from fetch unchanged", async () => {
    const networkError = new TypeError("fetch failed");
    (global.fetch as Mock).mockRejectedValue(networkError);
    const exporter = new ElasticExporter({
      endpoint: "https://es",
      apiKey: "k",
    });

    await expect(exporter.export(makeRecord())).rejects.toBe(networkError);
  });

  it("aborts a request that gets no response within timeoutMs", async () => {
    let signal: AbortSignal | undefined;
    (global.fetch as Mock).mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          signal = init.signal as AbortSignal;
          signal.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    const exporter = new ElasticExporter({
      endpoint: "https://es",
      apiKey: "k",
      timeoutMs: 20,
    });

    await expect(exporter.export(makeRecord())).rejects.toThrow(/aborted/);
    expect(signal?.aborted).toBe(true);
  });

  it("defaults the request timeout to 10 seconds", async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      (global.fetch as Mock).mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            signal = init.signal as AbortSignal;
            signal.addEventListener("abort", () => reject(new Error("abort")));
          }),
      );
      const exporter = new ElasticExporter({
        endpoint: "https://es",
        apiKey: "k",
      });
      const result = exporter.export(makeRecord()).catch((e) => e);

      await vi.advanceTimersByTimeAsync(9_999);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal?.aborted).toBe(true);
      expect(await result).toBeInstanceOf(Error);
    } finally {
      vi.useRealTimers();
    }
  });

  it("flush resolves without requests", async () => {
    const exporter = new ElasticExporter({
      endpoint: "https://es",
      apiKey: "k",
    });
    await exporter.flush();
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
