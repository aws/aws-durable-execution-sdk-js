// The operations add a suffix to the name, up to ".terminate". The service
// accepts operation names of at most 256 characters. So a name over 246
// characters is rejected before any durable operation.
import { describe, expect, it } from "vitest";
import type { DurableContext } from "@aws/durable-execution-sdk-js";
import { microvm, microvmSession } from "..";
import { validateBaseConfig } from "../shared";
import { baseConfig, FakeMicrovmsClient } from "./fakes";

const config = baseConfig(new FakeMicrovmsClient());

describe("MicroVM operation name length", () => {
  it("accepts a name of 246 characters", () => {
    expect(() => validateBaseConfig("b".repeat(246), config)).not.toThrow();
  });

  it.each([247, 256, 300])("rejects a name of %i characters", (length) => {
    expect(() => validateBaseConfig("b".repeat(length), config)).toThrow(
      TypeError,
    );
    expect(() => validateBaseConfig("b".repeat(length), config)).toThrow(
      /at most 246 characters/,
    );
  });

  // The context is never used: the call rejects before any durable operation.
  const context = {} as unknown as DurableContext;

  it("rejects microvm with a name of 247 characters", async () => {
    await expect(microvm(context, "b".repeat(247), {}, config)).rejects.toThrow(
      /at most 246 characters/,
    );
  });

  it("rejects microvmSession with a name of 247 characters", async () => {
    await expect(
      microvmSession(context, "b".repeat(247), config, async () => "x"),
    ).rejects.toThrow(/at most 246 characters/);
  });
});
