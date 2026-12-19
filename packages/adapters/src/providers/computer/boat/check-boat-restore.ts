/** Opt-in paid smoke test. See docs/self-host-sandbox-providers.md. */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { WorkspaceTooLargeError } from "@rakazo/adapter-kit";
import {
  checkpointComputerWorkspace,
  restoreComputerWorkspace,
} from "../../../computers/computer-workspace.js";
import { LocalAgentHomeStore } from "../../../storage/home.js";
import { BoatSandboxProvider } from "./boat-sandbox.js";

const apiKey = process.env.BOAT_API_KEY?.trim();
if (!apiKey) throw new Error("Set BOAT_API_KEY to a disposable test account's key");
const large = process.argv.includes("--large");
const provider = new BoatSandboxProvider({ apiKey });
const root = await mkdtemp(path.join(tmpdir(), "boat-restore-"));
const store = new LocalAgentHomeStore(root);
const botId = "restore-test";
const homePath = store.pathFor(botId);
const context = {
  operationId: botId,
  traceId: botId,
  userId: botId,
  spaceId: botId,
  botId,
  signal: AbortSignal.timeout(30 * 60_000),
};
try {
  await mkdir(homePath, { recursive: true });
  for (let group = 0; group < (large ? 800 : 1); group++) {
    const dir = path.join(homePath, String(group));
    await mkdir(dir);
    await Promise.all(
      Array.from({ length: 100 }, (_, index) =>
        writeFile(path.join(dir, String(index)), String(index)),
      ),
    );
  }
  const payload = await open(path.join(homePath, "payload"), "wx");
  const expected = createHash("sha256");
  try {
    for (let i = 0; i < (large ? 132 : 2); i++) {
      const chunk = randomBytes(16 * 1024 * 1024);
      expected.update(chunk);
      await payload.writeFile(chunk);
    }
  } finally {
    await payload.close();
  }
  const guest = await provider.provision({ botId, homePath }, context);
  try {
    await provider.prepare(guest, context);
    for (const pass of ["full", "incremental"]) {
      const ref = pass === "full" ? guest : { ...guest, fresh: false };
      await writeFile(path.join(homePath, "marker"), pass);
      const start = performance.now();
      await restoreComputerWorkspace(store, provider, botId, ref, context);
      assert.equal(new TextDecoder().decode(await provider.readFile(ref, "marker", context)), pass);
      process.stdout.write(`${pass} verified in ${Math.round(performance.now() - start)} ms\n`);
    }
    const stopStarted = performance.now();
    await provider.stop(guest, context);
    assert.ok(await provider.isStopped(guest, context));
    const resumeStarted = performance.now();
    const resumed = await provider.provision(
      { botId, homePath, providerKind: guest.kind, providerRef: guest.providerRef },
      context,
    );
    if (resumed.id !== guest.id) {
      await provider.destroy(
        resumed,
        { ...context, signal: AbortSignal.timeout(120000) },
        { requireRemoval: true },
      );
      assert.fail("Expected the original guest to resume");
    }
    assert.equal(resumed.fresh, false);
    assert.equal(
      new TextDecoder().decode(await provider.readFile(resumed, "marker", context)),
      "incremental",
    );
    process.stdout.write(
      `stop verified in ${Math.round(resumeStarted - stopStarted)} ms, same guest resumed in ${Math.round(performance.now() - resumeStarted)} ms\n`,
    );
    const backup = "round-trip";
    const start = performance.now();
    assert.ok(await checkpointComputerWorkspace(store, provider, backup, resumed, context));
    const saved = store.pathFor(backup);
    const actual = createHash("sha256");
    for await (const chunk of createReadStream(path.join(saved, "payload"))) actual.update(chunk);
    assert.equal(actual.digest("hex"), expected.digest("hex"));
    assert.equal(await readFile(path.join(saved, "marker"), "utf8"), "incremental");
    process.stdout.write(`checkpoint verified in ${Math.round(performance.now() - start)} ms\n`);
    await assert.rejects(
      checkpointComputerWorkspace(store, provider, backup, resumed, context, undefined, {
        maxBytes: 1024,
        maxFiles: 100_000,
      }),
      (error: unknown) =>
        error instanceof WorkspaceTooLargeError &&
        error.limit === "bytes" &&
        (error.selected?.bytes ?? 0) >= 32 * 1024 * 1024,
    );
    assert.equal(await readFile(path.join(saved, "marker"), "utf8"), "incremental");
    process.stdout.write("over-limit protection verified\n");
  } finally {
    await provider.destroy(
      guest,
      { ...context, signal: AbortSignal.timeout(120000) },
      { requireRemoval: true },
    );
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
