// A decider-only consumer must compile without the optional inline runtime
// packages. The published ai declarations must not import their types.
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const packageDir = join(__dirname, "../../..");
const repo = join(__dirname, "../../../../..");

it("keeps the optional inline packages out of the ai declaration graph", () => {
  const declarations = join(packageDir, "dist-types");
  expect(
    existsSync(declarations),
    "build @aws/durable-execution-sdk-js-extensions first",
  ).toBe(true);

  const consumer = mkdtempSync(join(tmpdir(), "inline-types-"));
  try {
    const scope = join(consumer, "node_modules", "@aws");
    const installed = join(scope, "durable-execution-sdk-js-extensions");
    mkdirSync(installed, { recursive: true });
    cpSync(join(packageDir, "package.json"), join(installed, "package.json"));
    cpSync(declarations, join(installed, "dist-types"), { recursive: true });
    // The core SDK is the one required peer. It is built next to this package.
    symlinkSync(
      join(repo, "packages", "aws-durable-execution-sdk-js"),
      join(scope, "durable-execution-sdk-js"),
      "dir",
    );
    writeFileSync(
      join(consumer, "consumer.ts"),
      'import { decider } from "@aws/durable-execution-sdk-js-extensions/ai";\nconsole.log(typeof decider);\n',
    );

    const result = spawnSync(
      join(repo, "node_modules", ".bin", "tsc"),
      [
        "--noEmit",
        "--strict",
        "--skipLibCheck",
        "false",
        "--module",
        "Node16",
        "--moduleResolution",
        "Node16",
        "--target",
        "ES2022",
        "--types",
        "node",
        "--typeRoots",
        join(repo, "node_modules", "@types"),
        "consumer.ts",
      ],
      { cwd: consumer, encoding: "utf8" },
    );

    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("");
    expect(result.status).toBe(0);
  } finally {
    rmSync(consumer, { recursive: true, force: true });
  }
}, 30_000);
