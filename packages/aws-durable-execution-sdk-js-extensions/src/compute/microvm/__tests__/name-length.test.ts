// The operations add a suffix to the name, up to ".terminate". The service
// accepts operation names of at most 256 characters. So a name over 246
// characters is rejected before any durable operation.
import { describe, expect, it } from "vitest";
import type { DurableContext } from "@aws/durable-execution-sdk-js";
import { microvm, microvmSession } from "..";
import { validateBaseConfig, validateJobName } from "../shared";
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

// A session job adds a suffix to its job name, up to ".callback". So a job
// name over 247 characters is rejected before any durable operation.
describe("MicroVM session job name length", () => {
  it("accepts a job name of 247 characters", () => {
    expect(() => validateJobName("pipeline", "b".repeat(247))).not.toThrow();
  });

  it.each([248, 256, 300])("rejects a job name of %i characters", (length) => {
    expect(() => validateJobName("pipeline", "b".repeat(length))).toThrow(
      TypeError,
    );
    expect(() => validateJobName("pipeline", "b".repeat(length))).toThrow(
      /at most 247 characters/,
    );
  });
});
