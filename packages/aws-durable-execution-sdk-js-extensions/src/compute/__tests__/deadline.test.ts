import { describe, expect, it, vi } from "vitest";
import { callBeforeDeadline, callBudgetMs } from "../deadline";
import { sendJob } from "../microvm/request";
import { FakeEndpoint, FakeMicrovmsClient } from "../microvm/__tests__/fakes";

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const expired = (): Error => new Error("expired");

/** Runs `body` with a fixed clock. */
const atTime = <T>(now: number, body: () => T): T => {
  const spy = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    return body();
  } finally {
    spy.mockRestore();
  }
};

describe("callBudgetMs", () => {
  it("rounds a fractional budget down", () => {
    expect(
      atTime(1_000_000, () => callBudgetMs(1_005_000.9, 10_000, expired)),
    ).toBe(5_000);
  });

  it("caps a budget of 2^31 ms or more at 2^31 - 1 ms", () => {
    expect(
      atTime(1_000_000, () =>
        callBudgetMs(
          1_000_000 + 2 ** 31 + 5_000,
          Number.MAX_SAFE_INTEGER,
          expired,
        ),
      ),
    ).toBe(2 ** 31 - 1);
  });

  it("caps the cap when there is no deadline", () => {
    expect(callBudgetMs(undefined, 2 ** 40, expired)).toBe(2 ** 31 - 1);
  });

  it("keeps a cap of 0", () => {
    expect(atTime(1_000_000, () => callBudgetMs(1_005_000, 0, expired))).toBe(
      0,
    );
  });
});

describe("a host that reports a fractional or very large remaining time", () => {
  it("callBeforeDeadline runs the call with a fractional deadline", async () => {
    const result = await callBeforeDeadline(
      async () => "ok",
      Date.now() + 60_000.5,
      expired,
    );
    expect(result).toBe("ok");
  });

  it("callBeforeDeadline does not abort at once for a deadline over 2^31 ms away", async () => {
    let signal: AbortSignal | undefined;
    await callBeforeDeadline(
      async (options) => {
        signal = options.abortSignal;
        await wait(30);
      },
      Date.now() + 2 ** 31 + 1_000,
      expired,
    );
    expect(signal?.aborted).toBe(false);
  });

  it("sendJob delivers with a fractional remaining time", async () => {
    await expect(
      sendJob({
        client: new FakeMicrovmsClient().asClient(),
        fetch: new FakeEndpoint().fetch,
        microvmId: "mvm-1",
        endpoint: "mvm-1.example",
        path: "/job",
        port: 8080,
        body: "{}",
        retryWindowMs: 60_000,
        remainingTimeMs: () => 889_999.26,
        log: vi.fn(),
      }),
    ).resolves.toBe(202);
  });
});
