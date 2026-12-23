import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const tlaBin = path.join(repoRoot, "node_modules/.bin/tla");

function tlaModelFiles() {
  const output = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "*.tla.ts"],
    {
      cwd: repoRoot,
      encoding: "utf8",
    },
  );
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();
}

test("committed TLA-ts models pass model checking", () => {
  const files = tlaModelFiles();
  assert.ok(files.length > 0, "Expected at least one committed *.tla.ts model");
  for (const file of files) {
    try {
      execFileSync(tlaBin, [file], {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      const stdout =
        error && typeof error === "object" && "stdout" in error ? String(error.stdout) : "";
      const stderr =
        error && typeof error === "object" && "stderr" in error ? String(error.stderr) : "";
      assert.fail(`TLA-ts model failed for ${file}:\n${stdout}\n${stderr}`);
    }
  }
});
