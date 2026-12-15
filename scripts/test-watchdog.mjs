#!/usr/bin/env node
// Runs a command under a hard timeout and kills the whole process tree when the timeout
// passes, so a test that hangs (or OOMs and stalls) reports as a failure instead of looping
// forever. Exit code 124 on timeout (like coreutils `timeout`); the child's own code
// otherwise, with its output forwarded live.
// Usage: node scripts/test-watchdog.mjs [--timeout <duration>] -- <command> [args...]
//   pnpm watchdog --timeout 600s -- pnpm exec vitest run path/to/file.test.ts
// Duration is milliseconds, or seconds with a trailing "s" (e.g. 90s). Default 180s.
import { spawn, spawnSync } from "node:child_process";
import { writeSync } from "node:fs";
import path from "node:path";
import { spawnPnpm } from "./pnpm.mjs";

const MAX_TIMEOUT_MS = 2_147_483_647;
const GRACE_MS = 2_000;
const USAGE = "Usage: node scripts/test-watchdog.mjs [--timeout <duration>] -- <command> [args...]";

const args = process.argv.slice(2);
const separator = args.indexOf("--");
const flags = separator < 0 ? args : args.slice(0, separator);
const command = separator < 0 ? [] : args.slice(separator + 1);

function say(text) {
  try {
    writeSync(2, text);
  } catch {
    // The downstream reader is gone; there is nowhere left to report to.
  }
}

function usageError(message) {
  say(`test-watchdog: ${message}\n${USAGE}\n`);
  process.exit(2);
}

function parseTimeout(text) {
  const trimmed = text.trim();
  const milliseconds = trimmed.endsWith("s")
    ? Number(trimmed.slice(0, -1)) * 1000
    : Number(trimmed);
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return Number.NaN;
  return Math.round(milliseconds);
}

let timeoutMs = 180_000;
for (let i = 0; i < flags.length; i += 1) {
  if (flags[i] !== "--timeout") usageError(`unknown option "${flags[i]}"`);
  const parsed = parseTimeout(flags[i + 1] ?? "");
  if (!Number.isFinite(parsed)) usageError(`--timeout needs a duration, got "${flags[i + 1]}"`);
  if (parsed > MAX_TIMEOUT_MS)
    usageError(`--timeout must be at most ${MAX_TIMEOUT_MS}ms, got "${flags[i + 1]}"`);
  timeoutMs = parsed;
  i += 1;
}

if (!command.length) usageError("a command is required after --");

const [executable, ...rest] = command;
// A bare `pnpm` is a .cmd shim on Windows, which spawn cannot run directly; the repo
// helper resolves it to pnpm's Node entry (or the standalone executable) instead.
const isPnpm = path.basename(executable).replace(/\.(cmd|exe|ps1)$/i, "") === "pnpm";
const spawnOptions = {
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
  detached: process.platform !== "win32",
};
const child = isPnpm ? spawnPnpm(rest, spawnOptions) : spawn(executable, rest, spawnOptions);

const streamsEnded = Promise.all([
  new Promise((resolve) => child.stdout.once("end", resolve)),
  new Promise((resolve) => child.stderr.once("end", resolve)),
]);

let output = "";
function forward(chunk, fd) {
  output += chunk.toString();
  if (output.length > 64 * 1024) output = output.slice(-32 * 1024);
  try {
    writeSync(fd, chunk);
  } catch {
    // The downstream reader is gone; keep capturing for the timeout report.
  }
}
child.stdout.on("data", (chunk) => forward(chunk, 1));
child.stderr.on("data", (chunk) => forward(chunk, 2));

function killTree() {
  if (process.platform === "win32") {
    // SIGKILL reaches only the direct child on Windows; taskkill /T walks the tree.
    if (child.pid)
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        timeout: 5_000,
      });
    child.kill("SIGKILL");
    return;
  }
  try {
    if (child.pid) process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

let timedOut = false;
let finished = false;
let graceTimer;

async function finish(code, signal) {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  clearTimeout(graceTimer);
  if (!timedOut) {
    process.exit(code ?? 1);
    return;
  }
  // A descendant that outlived the kill can hold the pipes open; wait only briefly for
  // the buffered tail, then report and exit instead of hanging with the child.
  await Promise.race([streamsEnded, new Promise((resolve) => setTimeout(resolve, GRACE_MS))]);
  const tail = output.trim().split("\n").slice(-20).join("\n");
  say(
    `test-watchdog: timed out after ${timeoutMs / 1000}s; killed ${executable} (signal ${signal ?? "SIGKILL"})\n`,
  );
  if (tail) say(`--- last output ---\n${tail}\n`);
  process.exit(124);
}

const timer = setTimeout(() => {
  timedOut = true;
  killTree();
  graceTimer = setTimeout(() => {
    child.stdout.destroy();
    child.stderr.destroy();
    void finish(null, "SIGKILL");
  }, GRACE_MS);
}, timeoutMs);

child.on("error", (error) => {
  clearTimeout(timer);
  say(`test-watchdog: could not start ${executable}: ${error.message}\n`);
  process.exit(2);
});
child.on("close", (code, signal) => void finish(code, signal));
