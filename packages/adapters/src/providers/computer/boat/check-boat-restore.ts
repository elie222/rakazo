/** Opt-in paid smoke test. See docs/self-host-sandbox-providers.md. */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { WorkspaceTooLargeError } from "@rakazo/adapter-kit";
import { openArtifact, sealArtifact } from "@rakazo/db";
import { createLogger, installLogger } from "@rakazo/logging";
import {
  checkpointComputerWorkspace,
  restoreComputerWorkspace,
} from "../../../computers/computer-workspace.js";
import { LocalAgentHomeStore } from "../../../storage/home.js";
import { packHome, unpackHome } from "../../../storage/home-archive.js";
import { compressHome, decodeHome } from "../../../storage/home-blocks.js";
import { createBoatClient } from "./boat-client.js";
import { BoatSandboxProvider } from "./boat-sandbox.js";

import { checkBoatBlocks } from "./check-boat-blocks.js";

const apiKey = process.env.BOAT_API_KEY?.trim();
if (!apiKey) throw new Error("Set BOAT_API_KEY to a disposable test account's key");
const aboveLimit = process.argv.includes("--above-limit");
const large = !aboveLimit && process.argv.includes("--large");
const lowSpace = process.argv.includes("--low-space");
if (lowSpace && (large || aboveLimit)) throw new Error("Run --low-space separately");
const coldRecovery = process.argv.includes("--cold-recovery");
if (coldRecovery && (large || aboveLimit)) throw new Error("Run --cold-recovery separately");
const batches: number[] = [];
const uploads: number[] = [];
const downloads: (number | undefined)[] = [];
installLogger(
  createLogger({
    service: "boat-restore-test",
    sinks: [
      {
        write(event) {
          if (
            event.message === "computer.restore_verified" &&
            typeof event.uploadedBytes === "number"
          )
            uploads.push(event.uploadedBytes);
          if (event.message === "computer.workspace_archive" && event.completed) {
            batches.push(Number(event.archiveParts));
            downloads.push(typeof event.archiveBytes === "number" ? event.archiveBytes : undefined);
          }
        },
      },
    ],
  }),
);
// Only the disposable guest's archive commands see the simulated free space.
// Enforce the same per-file ceiling in Bash so one full archive cannot succeed.
function constrainedClient(key: string) {
  const client = createBoatClient({ apiKey: key });
  const command = client.command.bind(client);
  client.command = (request, init) => {
    if (!("commandRequest" in request)) return command(request, init);
    const input = request.commandRequest;
    const script = input.command.replace(
      "archive=",
      'ulimit -f 49152 || exit 2; df() { if [ "$3" = /tmp ]; then echo 0; else echo 50331648; fi; }; archive=',
    );
    return command({ ...request, commandRequest: { ...input, command: script } }, init);
  };
  return client;
}
const provider = new BoatSandboxProvider(
  { apiKey },
  lowSpace ? constrainedClient(apiKey) : undefined,
);
const root = await mkdtemp(path.join(tmpdir(), "boat-restore-"));
const limits = aboveLimit ? { maxBytes: 6 * 1024 ** 3, maxFiles: 100_000 } : undefined;
const store = new LocalAgentHomeStore(root, limits);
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
  const extra = lowSpace ? randomBytes(32 * 1024 ** 2) : undefined;
  if (extra) {
    await writeFile(path.join(homePath, "extra"), extra);
    await writeFile(path.join(homePath, "chunked"), extra.subarray(0, 16 * 1024 ** 2));
  }
  const payload = await open(path.join(homePath, "payload.tar"), "wx");
  const expected = createHash("sha256");
  try {
    const randomChunks = large ? 132 : lowSpace ? 4 : 2;
    const zeros = Buffer.alloc(16 * 1024 ** 2);
    for (let i = 0; i < randomChunks + (aboveLimit ? 320 : 0); i++) {
      const chunk = i < randomChunks ? randomBytes(zeros.length) : zeros;
      expected.update(chunk);
      await payload.writeFile(chunk);
    }
  } finally {
    await payload.close();
  }
  if (aboveLimit) {
    const key = { id: botId, spaceId: botId, version: 1, key: randomBytes(32) };
    const archive = path.join(root, "checkpoint");
    const blocks = compressHome(packHome(homePath, undefined, limits));
    await writeFile(archive, sealArtifact(key, botId, blocks), { signal: context.signal });
    const cold = store.pathFor("cold");
    await mkdir(cold);
    const source = openArtifact(async () => key, botId, createReadStream(archive));
    await unpackHome(decodeHome(source, context.signal), cold, undefined, context.signal);
    process.stdout.write(`compressed checkpoint verified at ${(await stat(archive)).size} bytes\n`);
  }
  const restoreId = aboveLimit ? "cold" : botId;
  let recover: Awaited<ReturnType<typeof checkBoatBlocks>> | undefined;
  const guest = await provider.provision({ botId, homePath }, context);
  try {
    await provider.prepare(guest, context);
    for (const pass of ["full", "incremental"]) {
      const ref = pass === "full" ? guest : { ...guest, fresh: false };
      await writeFile(path.join(store.pathFor(restoreId), "marker"), pass);
      const start = performance.now();
      await restoreComputerWorkspace(store, provider, restoreId, ref, context);
      assert.equal(new TextDecoder().decode(await provider.readFile(ref, "marker", context)), pass);
      process.stdout.write(
        `${pass} uploaded ${uploads.at(-1)} bytes, verified in ${Math.round(performance.now() - start)} ms\n`,
      );
    }
    assert.equal(uploads.length, 2);
    // The unchanged random payload cannot compress away. Its absence proves reuse.
    assert.ok(uploads[0]! >= 32 * 1024 ** 2 && uploads[1]! < 32 * 1024 ** 2);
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
    const saved = store.pathFor(backup);
    const payloadDigest = expected.digest("hex");
    const verifyCheckpoint = async (marker: string) => {
      assert.ok(await checkpointComputerWorkspace(store, provider, backup, resumed, context));
      const actual = createHash("sha256");
      for await (const chunk of createReadStream(path.join(saved, "payload.tar")))
        actual.update(chunk);
      assert.equal(actual.digest("hex"), payloadDigest);
      if (extra) {
        assert.ok((await readFile(path.join(saved, "extra"))).equals(extra));
        assert.ok(
          (await readFile(path.join(saved, "chunked"))).equals(extra.subarray(0, 16 * 1024 ** 2)),
        );
      }
      assert.equal(await readFile(path.join(saved, "marker"), "utf8"), marker);
    };
    let marker = "incremental";
    await verifyCheckpoint(marker);
    if (lowSpace) {
      assert.ok(batches[0]! >= 2);
      process.stdout.write("direct file and archive batches verified under a 48 MiB file limit\n");
    }
    if (aboveLimit || lowSpace) {
      for (let i = 0; i < 100; i++) {
        assert.equal(await readFile(path.join(saved, "0", String(i)), "utf8"), String(i));
      }
    }
    process.stdout.write(`checkpoint verified in ${Math.round(performance.now() - start)} ms\n`);
    if (!large && !aboveLimit) {
      recover = await checkBoatBlocks(root, saved, async () => {
        marker = "Incremental";
        await provider.writeFile(
          resumed,
          { path: "marker", content: Buffer.from(marker) },
          context,
        );
        await verifyCheckpoint(marker);
      });
      if (!coldRecovery) await recover(path.join(root, "after"));
      assert.equal(downloads.length, 2);
      assert.ok((downloads[1] ?? Infinity) < 1024 ** 2, "unchanged guest payload downloaded again");
      process.stdout.write(
        `checkpoint download bytes before and after a one-byte edit: ${downloads[0] ?? "unknown"}, ${downloads[1] ?? "unknown"}\n`,
      );
      if (extra) {
        // Two new incompressible files need batches even after both originals are reused.
        for (const name of ["new-a", "new-b"])
          await provider.writeFile(resumed, { path: name, content: extra }, context);
        await verifyCheckpoint(marker);
        assert.ok(batches.at(-1)! >= 2);
        assert.ok(downloads.at(-1)! < 66 * 1024 ** 2);
        for (const name of ["new-a", "new-b"])
          assert.ok((await readFile(path.join(saved, name))).equals(extra));
        process.stdout.write(`batched reuse verified at ${downloads.at(-1)} bytes\n`);
      }
      const stale = await open(path.join(saved, "payload.tar"), "r+");
      try {
        const byte = Buffer.alloc(1);
        await stale.read(byte, 0, 1, 0);
        byte[0] = byte[0]! ^ 255;
        await stale.write(byte, 0, 1, 0);
      } finally {
        await stale.close();
      }
      await verifyCheckpoint(marker);
      assert.ok((downloads.at(-1) ?? 0) >= 32 * 1024 ** 2);
      process.stdout.write("stale cache fallback verified\n");
    }
    await assert.rejects(
      checkpointComputerWorkspace(store, provider, backup, resumed, context, undefined, {
        maxBytes: 1024,
        maxFiles: 100_000,
      }),
      (error: unknown) =>
        error instanceof WorkspaceTooLargeError &&
        error.limit === "bytes" &&
        (error.selected?.bytes ?? 0) >= 32 * 1024 * 1024 &&
        !!error.selected?.groups?.some(
          (group) => group.kind === "archives" && group.bytes >= 32 * 1024 ** 2,
        ),
    );
    assert.equal(await readFile(path.join(saved, "marker"), "utf8"), marker);
    process.stdout.write("over-limit protection verified\n");
  } finally {
    await provider.destroy(
      guest,
      { ...context, signal: AbortSignal.timeout(120000) },
      { requireRemoval: true },
    );
  }
  if (coldRecovery) {
    assert.ok(recover);
    // Start with an empty checkout after the original provider disk has gone.
    const restored = "recovered";
    const dest = store.pathFor(restored);
    const digest = await recover(dest);
    const replacement = await provider.provision({ botId, homePath: dest }, context);
    try {
      assert.notEqual(replacement.id, guest.id);
      await provider.prepare(replacement, context);
      await restoreComputerWorkspace(store, provider, restored, replacement, context);
      const exported = "replacement-export";
      assert.ok(await checkpointComputerWorkspace(store, provider, exported, replacement, context));
      const hash = createHash("sha256");
      for await (const block of packHome(store.pathFor(exported))) hash.update(block);
      assert.equal(hash.digest("hex"), digest);
      process.stdout.write("cold recovery verified on a replacement guest\n");
    } finally {
      await provider.destroy(
        replacement,
        { ...context, signal: AbortSignal.timeout(120000) },
        { requireRemoval: true },
      );
    }
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
