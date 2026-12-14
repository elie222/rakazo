// Registered like scripts/pnpm.test.mjs: run by the root `test` script and the CI script
// tests, which use node --test. The Vitest processes project collects TypeScript suites, so
// this plain node:test file stays out of vitest.processes.json.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "test-watchdog.mjs");

const fixture = mkdtempSync(path.join(tmpdir(), "test-watchdog-"));
after(() => {
  try {
    rmSync(fixture, { recursive: true, force: true });
  } catch {
    // A grandchild that outlived a failed run can still hold the folder open.
  }
});

function runWatchdog(args, timeout = 30_000) {
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout });
}

/** Runs the watchdog on a command that never exits, with a short timeout. */
function runOnStuckCommand() {
  return runWatchdog([
    "--timeout",
    "1500",
    "--",
    process.execPath,
    "-e",
    "setInterval(() => {}, 1000)",
  ]);
}

test("kills a stuck command and reports it as a failure", () => {
  const result = runOnStuckCommand();
  assert.equal(result.status, 124, "a timed-out run exits 124, like coreutils timeout");
  assert.match(result.stderr, /timed out after 1\.5s/);
  assert.match(result.stderr, /killed/i);
});

test("a command that finishes keeps its own exit code and output", () => {
  const ok = runWatchdog(["--timeout", "10s", "--", process.execPath, "-e", "process.exit(0)"]);
  assert.equal(ok.status, 0);

  const failed = runWatchdog([
    "--timeout",
    "10s",
    "--",
    process.execPath,
    "-e",
    "process.stderr.write('diagnostic line\\n'); process.exit(3)",
  ]);
  assert.equal(failed.status, 3);
  assert.match(failed.stderr, /diagnostic line/, "a failing command's output reaches the caller");
});

test("prints the tail of a timed-out command's output", () => {
  const file = path.join(fixture, "noisy.mjs");
  writeFileSync(file, "console.log('before the hang'); setInterval(() => {}, 1000);\n");
  const result = runWatchdog(["--timeout", "10s", "--", process.execPath, file]);
  assert.equal(result.status, 124);
  assert.match(result.stderr, /before the hang/);
});

test("kills the whole process tree of a stuck launcher", async () => {
  const heartbeat = path.join(fixture, "heartbeat");
  writeFileSync(heartbeat, "");
  const grandchild = path.join(fixture, "grandchild.mjs");
  writeFileSync(
    grandchild,
    `import { appendFileSync } from "node:fs";\n` +
      `setInterval(() => appendFileSync(${JSON.stringify(heartbeat)}, "x"), 100);\n` +
      `setInterval(() => {}, 1000);\n`,
  );
  const launcher = path.join(fixture, "launcher.mjs");
  writeFileSync(
    launcher,
    `import { spawn } from "node:child_process";\n` +
      `spawn(process.execPath, [${JSON.stringify(grandchild)}], { stdio: "inherit" });\n` +
      `setInterval(() => {}, 1000);\n`,
  );

  const result = runWatchdog(["--timeout", "1500", "--", process.execPath, launcher]);
  assert.equal(result.status, 124);
  const afterKill = readFileSync(heartbeat).length;
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.equal(
    readFileSync(heartbeat).length,
    afterKill,
    "the grandchild must not survive the timeout",
  );
});

test("rejects an unknown option without starting the command", () => {
  const marker = path.join(fixture, "started");
  const result = runWatchdog([
    "--bogus",
    "--",
    process.execPath,
    "-e",
    `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x")`,
  ]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown option "--bogus"/);
  assert.equal(existsSync(marker), false, "the command must not have started");
});

test("rejects a timeout too large for a single timer", () => {
  const result = runWatchdog([
    "--timeout",
    "999999999999",
    "--",
    process.execPath,
    "-e",
    "process.exit(0)",
  ]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /at most 2147483647ms/);
});
