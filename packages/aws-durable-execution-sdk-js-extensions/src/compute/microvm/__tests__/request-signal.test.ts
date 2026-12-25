// The request step stops when its StepContext.signal aborts: an abandoned
// map or parallel item must not keep sending its job.
import { vi, describe, it, expect } from "vitest";
import { sendJob } from "../request";
import { FakeEndpoint, FakeMicrovmsClient, hangUntilAborted } from "./fakes";

const sendWith = (
  endpoint: FakeEndpoint,
  signal: AbortSignal | undefined,
  extra: { sleep?: (ms: number) => Promise<void> } = {},
) =>
  sendJob({
    client: new FakeMicrovmsClient().asClient(),
    fetch: endpoint.fetch,
    microvmId: "mvm-1",
    endpoint: "mvm-1.example",
    path: "/job",
    port: 8080,
    body: "{}",
    retryWindowMs: 60_000,
    remainingTimeMs: () => undefined,
    log: vi.fn(),
    signal,
    ...extra,
  });

describe("sendJob with an abort signal", () => {
  it("sends no request when the signal is already aborted", async () => {
    const endpoint = new FakeEndpoint();
    const reason = new Error("batch done");

    await expect(sendWith(endpoint, AbortSignal.abort(reason))).rejects.toBe(
      reason,
    );
    expect(endpoint.requests).toHaveLength(0);
  });

  it("stops a request that waits for an answer, and throws the reason", async () => {
    const endpoint = new FakeEndpoint();
    endpoint.responses = ["hang"];
    const controller = new AbortController();
    const reason = new Error("batch done");

    const result = sendWith(endpoint, controller.signal).catch(
      (e: unknown) => e,
    );
    await vi.waitFor(() => expect(endpoint.requests).toHaveLength(1));
    controller.abort(reason);

    expect(await result).toBe(reason);
    expect(endpoint.requests).toHaveLength(1);
  });

  it("stops the backoff sleep at once, and sends no further request", async () => {
    const endpoint = new FakeEndpoint();
    endpoint.responses = Array.from({ length: 20 }, () => 503);
    const controller = new AbortController();
    const reason = new Error("batch done");

    // The default sleep: the first backoff is 250 ms.
    const started = Date.now();
    const result = sendWith(endpoint, controller.signal).catch(
      (e: unknown) => e,
    );
    await vi.waitFor(() => expect(endpoint.requests).toHaveLength(1));
    controller.abort(reason);

    expect(await result).toBe(reason);
    expect(Date.now() - started).toBeLessThan(200);
    expect(endpoint.requests).toHaveLength(1);
  });

  it("stops after a sleep that does not honor the signal", async () => {
    const endpoint = new FakeEndpoint();
    endpoint.responses = Array.from({ length: 20 }, () => 503);
    const controller = new AbortController();
    const reason = new Error("batch done");

    await expect(
      sendWith(endpoint, controller.signal, {
        sleep: async () => controller.abort(reason),
      }),
    ).rejects.toBe(reason);
    expect(endpoint.requests).toHaveLength(1);
  });

  it("stops the auth token call when the signal aborts", async () => {
    const client = new FakeMicrovmsClient();
    client.tokenResponses = [hangUntilAborted];
    const controller = new AbortController();
    const reason = new Error("batch done");

    const result = sendJob({
      client: client.asClient(),
      fetch: new FakeEndpoint().fetch,
      microvmId: "mvm-1",
      endpoint: "mvm-1.example",
      path: "/job",
      port: 8080,
      body: "{}",
      retryWindowMs: 60_000,
      remainingTimeMs: () => undefined,
      log: vi.fn(),
      signal: controller.signal,
    }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(client.tokenInputs).toHaveLength(1));
    controller.abort(reason);

    expect(await result).toBe(reason);
  });

  it("delivers as before without a signal", async () => {
    const endpoint = new FakeEndpoint();
    endpoint.responses = [503, 202];

    await expect(sendWith(endpoint, undefined)).resolves.toBe(202);
    expect(endpoint.requests).toHaveLength(2);
  });
});
