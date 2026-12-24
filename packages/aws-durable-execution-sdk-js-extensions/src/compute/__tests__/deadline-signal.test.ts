import { describe, expect, it, vi } from "vitest";
import { callBeforeDeadline, INVOCATION_RESERVE_MS } from "../deadline";

const expired = (): Error => new Error("expired");

describe("callBeforeDeadline with the caller's signal", () => {
  it("passes both signals, and throws the caller's reason when it aborts", async () => {
    const controller = new AbortController();
    const reason = new Error("batch done");
    let seen: AbortSignal | undefined;

    const result = callBeforeDeadline(
      (options) => {
        seen = options.abortSignal;
        return new Promise((_resolve, reject) => {
          options.abortSignal?.addEventListener("abort", () =>
            reject(options.abortSignal?.reason),
          );
        });
      },
      Date.now() + INVOCATION_RESERVE_MS + 60_000,
      expired,
      controller.signal,
    ).catch((e: unknown) => e);
    await vi.waitFor(() => expect(seen).toBeDefined());
    controller.abort(reason);

    expect(await result).toBe(reason);
  });

  it("still throws the expiry error when the deadline aborts the call", async () => {
    const error = new Error("deadline");
    const controller = new AbortController();

    const result = await callBeforeDeadline(
      (options) =>
        new Promise((_resolve, reject) => {
          options.abortSignal?.addEventListener("abort", () =>
            reject(new Error("aborted")),
          );
        }),
      Date.now() + 1_050,
      () => error,
      controller.signal,
    ).catch((e: unknown) => e);

    expect(result).toBe(error);
  });

  it("passes the caller's signal when there is no deadline", async () => {
    const controller = new AbortController();
    let seen: AbortSignal | undefined;

    await callBeforeDeadline(
      async (options) => {
        seen = options.abortSignal;
      },
      undefined,
      expired,
      controller.signal,
    );

    expect(seen).toBe(controller.signal);
  });
});
