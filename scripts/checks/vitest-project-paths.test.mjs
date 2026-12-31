import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { isolatedTestFiles, partitionTestFiles } from "../vitest-project-paths.ts";

for (const [platform, paths] of [
  ["Windows", path.win32],
  ["POSIX", path.posix],
]) {
  test(`Vitest uses manifest and project paths for ${platform} glob results`, () => {
    const files = [
      "process.test.ts",
      "mocked.test.ts",
      "isolated-dom.test.tsx",
      "dom.test.tsx",
      "shared.test.ts",
    ].map((name) => paths.join("tests", name));
    const isolated = isolatedTestFiles(
      files,
      ["tests/process.test.ts"],
      (file) => file.endsWith("mocked.test.ts"),
      paths.sep,
    );
    assert.deepEqual(isolated, ["tests/mocked.test.ts"]);

    const partitioned = partitionTestFiles(
      files,
      ["tests/process.test.ts"],
      (file) => {
        if (file.endsWith("mocked.test.ts")) return "isolated";
        if (file.endsWith("isolated-dom.test.tsx")) return "isolated-dom";
        if (file.endsWith("dom.test.tsx")) return "shared-dom";
        return "shared";
      },
      paths.sep,
    );
    assert.deepEqual(partitioned, {
      isolated: ["tests/mocked.test.ts"],
      isolatedDom: ["tests/isolated-dom.test.tsx"],
      sharedDom: ["tests/dom.test.tsx"],
    });
  });
}
