// @ts-check
/**
 * Which capacity provider tests a run needs.
 *
 * The capacity provider deploy waits ~2-3 min for Lambda to publish the
 * version, so it is the slowest job on most pull requests. The deployed
 * code is the examples bundle: each example plus one shared vendors.js with
 * every package the examples import (the core SDK, otel, extensions). The
 * tests also run with the testing package.
 */

/**
 * Files that cannot change the deployed code or the tests: docs, and
 * packages the examples bundle does not import.
 */
export const UNUSED_FILES = new RegExp(
  [
    String.raw`\.md$`,
    String.raw`^(docs|release-notes|\.vscode|\.husky)/`,
    "^packages/aws-durable-execution-sdk-js-(telemetry-[^/]+|eslint-plugin|compute-worker|conformance-tests[^/]*)/",
    "^packages/(cjs|esm|cdk-bundling|lambda-runtime-detection)-integration-test/",
    "^packages/otel(-3)?-compatibility-fixtures/",
  ].join("|"),
);

/** @typedef {{ filename: string, previous_filename?: string }} PullRequestFile */

/**
 * Whether a pull request needs the capacity provider tests. Any file the
 * tests may use runs them. If the files cannot be listed, the tests run.
 * @param {() => Promise<PullRequestFile[]>} listFiles
 * @returns {Promise<{ run: boolean, reason: string }>}
 */
export async function capacityTestsNeeded(listFiles) {
  let files;
  try {
    files = await listFiles();
  } catch (error) {
    return { run: true, reason: `Could not list the files: ${error}` };
  }
  // A renamed file can move code in or out of a used package.
  const used = files
    .flatMap((f) => [f.filename, f.previous_filename ?? f.filename])
    .filter((path) => !UNUSED_FILES.test(path));
  return used.length > 0
    ? { run: true, reason: `Files the tests use:\n${used.join("\n")}` }
    : { run: false, reason: "No file the tests use changed" };
}

/**
 * The vitest file filters for an integration test run.
 * An explicit pattern wins. A capacity provider run filters to the test
 * files of its deployed functions: test-helper.ts names each function after
 * its test file, and without filters vitest imports all ~128 example test
 * files to skip all but a few. Any other run has no filter.
 * @param {object} options
 * @param {string | undefined} options.testPattern
 * @param {boolean} options.capacityProviderOnly
 * @param {string[]} options.functionNames such as ["step-basic"]
 * @returns {string[]} such as ["/step-basic.test.ts"]
 */
export function vitestFilters({
  testPattern,
  capacityProviderOnly,
  functionNames,
}) {
  if (testPattern) return [testPattern];
  if (capacityProviderOnly) {
    return functionNames.map((name) => `/${name}.test.ts`);
  }
  return [];
}
