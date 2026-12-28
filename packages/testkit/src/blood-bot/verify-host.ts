import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { emptyFrame, saveFrame } from "./screenshots.js";

// Run after bash apps/blood-bot/build.sh --verify-host, from the repository root.
const dir = resolve("test-report/blood-bot", new Date().toISOString().replaceAll(":", "-"));
await mkdir(dir, { recursive: true });
const bundle = resolve("apps/blood-bot/build/VerifyHost.app/Contents");
const child = spawn(`${bundle}/MacOS/BloodBot`, [], {
  env: {
    TMPDIR: process.env.TMPDIR,
    BLOOD_BOT_OUTPUT: dir,
  },
  stdio: ["pipe", "pipe", "inherit"],
});
const exit = once(child, "exit");
const input = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
let state = emptyFrame();
let seq = 0;
const send = (request: Record<string, unknown>) => {
  seq++;
  child.stdin.write(`${JSON.stringify(request)}\n`);
};
const has = (name: string) => state.buttons.includes(name);
const wait = async (predicate: () => boolean) => {
  const timer = setTimeout(() => {
    console.error("timeout", seq);
    child.stdin.end();
  }, 10000);
  try {
    for (;;) {
      const { done, value } = await input.next();
      assert(!done, "app exited");
      if (value.startsWith("saved ")) return value.split(" ").slice(1).map(Number);
      state = JSON.parse(value);
      if (state.sequence === seq && predicate()) return;
    }
  } finally {
    clearTimeout(timer);
  }
};
const shot = async (name: string) => {
  send({ shot: name });
  const dimensions = await wait(() => false);
  assert(dimensions);
  await saveFrame(dir, name, dimensions);
  await wait(() => true);
};
const click = async (name: string, next: string) => {
  assert(has(name), name);
  send({ click: name, pointer: true });
  await wait(() => has(next));
};
try {
  await wait(() => has("Connect"));
  if (process.argv.includes("--missing")) {
    assert(!has("Host on this Mac"));
    console.log("Hidden without the bundled host");
  } else {
    assert(has("Host on this Mac"), "Host fixture unavailable");
    for (const theme of ["light", "dark"]) {
      await shot(`${theme}-01-servers`);
      await click("Host on this Mac", "Start server");
      await shot(`${theme}-02-confirm`);
      await click("Start server", "Sign in");
      assert(has("Stop server") && has("Create account") && !has("Change server"));
      await shot(`${theme}-03-ready`);
      await click("Create account", "Back to sign in");
      for (const [field, text] of Object.entries({
        name: "Demo",
        email: "demo@example.test",
        password: "fixture-only",
      })) {
        send({ field: `account-${field}`, text });
        await wait(() => has("Back to sign in"));
      }
      await click("Create account", "Sign in");
      assert(state.labels.some((l) => l.includes("Account created")));
      await shot(`${theme}-04-registered`);
      await click("Stop server", "Host on this Mac");
      assert(!has("Sign in"));
      if (theme === "light") await click("Switch appearance", "Connect");
    }
  }
  console.log("Output", dir);
  send({ quit: true });
  assert.equal((await exit)[0], 0);
} finally {
  child.stdin.end();
  if (child.exitCode === null) child.kill();
}
