// @ts-check
//
// Regression tests for the npm publish workflow. Run locally with:
//   node --test .github/workflows/scripts/test-publish/*.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const workflowUrl = new URL("../../npm-publish.yml", import.meta.url);
const workflow = readFileSync(workflowUrl, "utf8");

/** @param {string} source */
function checkoutStep(source) {
  const step = source
    .split(/^ {6}- /m)
    .find((candidate) => candidate.startsWith("uses: actions/checkout@"));
  assert.ok(step, "npm-publish.yml must use actions/checkout");
  return step;
}

/** @param {string} source */
function assertNoCheckoutRef(source) {
  assert.doesNotMatch(
    checkoutStep(source),
    /(?:^|[\s,{])["']?ref["']?\s*:/im,
    "checkout must use the release event's tag ref so actions/checkout verifies the tag against github.sha",
  );
}

test("npm publish checkout uses the release event ref", () => {
  assertNoCheckoutRef(workflow);
});

for (const [style, withBlock] of [
  [
    "block",
    "        with:\n          ref: ${{ github.event.release.tag_name }}\n",
  ],
  ["flow", "        with: { ref: '${{ github.event.release.tag_name }}' }\n"],
  [
    "uppercase block",
    "        with:\n          REF: ${{ github.event.release.tag_name }}\n",
  ],
  [
    "mixed-case flow",
    "        with: { Ref: '${{ github.event.release.tag_name }}' }\n",
  ],
]) {
  test(`the checkout ref guard rejects a ${style}-style override`, () => {
    const withRefOverride = workflow.replace(
      /(uses: actions\/checkout@[^\n]+\n)/,
      `$1${withBlock}`,
    );
    assert.throws(
      () => assertNoCheckoutRef(withRefOverride),
      /checkout must use the release event's tag ref/,
    );
  });
}
