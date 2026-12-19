/** Opt-in paid smoke test. See docs/self-host-sandbox-providers.md. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { restoreComputerWorkspace } from "../../../computers/computer-workspace.js";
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
  try {
    for (let i = 0; i < (large ? 132 : 2); i++)
      await payload.writeFile(randomBytes(16 * 1024 * 1024));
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
