// @ts-check
//
// Unit tests for capacity-provider.mjs. Run locally with:
//   node --test .github/workflows/scripts/integration-test/*.test.mjs

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { capacityTestsNeeded, vitestFilters } from "./capacity-provider.mjs";

/** @param {...string} names */
const files =
  (...names) =>
  async () =>
    names.map((filename) => ({ filename }));

describe("capacityTestsNeeded", () => {
  test("skips when only docs and unused packages change", async () => {
    const result = await capacityTestsNeeded(
      files(
        "README.md",
        "packages/aws-durable-execution-sdk-js-examples/ADDING_EXAMPLES.md",
        "docs/adr/0001.md",
        "packages/aws-durable-execution-sdk-js-telemetry-mcp/src/a.ts",
        "packages/aws-durable-execution-sdk-js-eslint-plugin/src/a.ts",
        "packages/aws-durable-execution-sdk-js-compute-worker/src/a.ts",
        "packages/aws-durable-execution-sdk-js-conformance-tests-otel/a.ts",
        "packages/cjs-integration-test/test.js",
      ),
    );
    assert.equal(result.run, false);
  });

  for (const path of [
    "packages/aws-durable-execution-sdk-js/src/index.ts",
    "packages/aws-durable-execution-sdk-js-otel/src/index.ts",
    "packages/aws-durable-execution-sdk-js-testing/src/index.ts",
    "packages/aws-durable-execution-sdk-js-examples/src/examples/a.ts",
    // Bundled into the shared vendors.js of every capacity function.
    "packages/aws-durable-execution-sdk-js-extensions/src/index.ts",
    "package-lock.json",
    ".github/workflows/build.yml",
  ]) {
    test(`runs when ${path} changes`, async () => {
      const result = await capacityTestsNeeded(files("README.md", path));
      assert.equal(result.run, true);
      assert.ok(result.reason.includes(path), result.reason);
    });
  }

  test("runs when a used file is renamed into an unused package", async () => {
    const result = await capacityTestsNeeded(async () => [
      {
        filename: "packages/aws-durable-execution-sdk-js-telemetry-core/a.ts",
        previous_filename: "packages/aws-durable-execution-sdk-js/src/a.ts",
      },
    ]);
    assert.equal(result.run, true);
  });

  test("runs when the files cannot be listed", async () => {
    const result = await capacityTestsNeeded(async () => {
      throw new Error("API rate limit exceeded");
    });
    assert.equal(result.run, true);
    assert.match(result.reason, /API rate limit exceeded/);
  });
});

describe("vitestFilters", () => {
  const functionNames = ["step-basic", "otel-runtime-carrier"];

  test("a capacity provider run filters to its functions' test files", () => {
    assert.deepEqual(
      vitestFilters({
        testPattern: undefined,
        capacityProviderOnly: true,
        functionNames,
      }),
      ["/step-basic.test.ts", "/otel-runtime-carrier.test.ts"],
    );
  });

  test("an ordinary run has no filter", () => {
    assert.deepEqual(
      vitestFilters({
        testPattern: undefined,
        capacityProviderOnly: false,
        functionNames,
      }),
      [],
    );
  });

  test("an explicit pattern wins in both kinds of run", () => {
    for (const capacityProviderOnly of [true, false]) {
      assert.deepEqual(
        vitestFilters({
          testPattern: "step-basic",
          capacityProviderOnly,
          functionNames,
        }),
        ["step-basic"],
      );
    }
  });
});
