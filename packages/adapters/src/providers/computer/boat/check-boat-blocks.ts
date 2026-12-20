import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { openArtifact, sealArtifact } from "@rakazo/db";
import { packHome, unpackHome } from "../../../storage/home-archive.js";
import { compressHome, decodeHome } from "../../../storage/home-blocks.js";

// Isolated smoke-test store. Each invocation owns its directory and encryption key.
export async function checkBoatBlocks(root: string, saved: string, edit: () => Promise<void>) {
  const key = { id: "fixture", spaceId: "fixture", version: 1, key: randomBytes(32) };
  const dir = path.join(root, "blocks");
  await mkdir(dir);
  const known = new Set<string>();
  const put = async (id: string, data: AsyncIterable<Buffer>) => {
    const file = path.join(dir, id);
    await writeFile(file, sealArtifact(key, id, data), { flag: "wx" });
    return (await stat(file)).size;
  };
  const get = (id: string) =>
    openArtifact(async () => key, id, createReadStream(path.join(dir, id)));
  const save = async (revision: string) => {
    const ids: string[] = [];
    let written = 0;
    const hash = createHash("sha256");
    for await (const block of packHome(saved)) {
      hash.update(block);
      const id = createHash("sha256").update(block).digest("hex");
      ids.push(id);
      if (known.has(id)) continue;
      written += await put(id, compressHome(Readable.from([block])));
      known.add(id);
    }
    written += await put(revision, Readable.from([Buffer.from(ids.join("\n"))]));
    return { revision, written, digest: hash.digest("hex") };
  };
  const before = await save("before");
  await edit();
  const after = await save("after");
  assert.ok(after.written < 1024 * 1024, "unchanged payload was uploaded again");
  assert.notEqual(before.digest, after.digest);
  for (const { revision, written, digest } of [after, before]) {
    const ids = (await buffer(get(revision))).toString().split("\n");
    async function* archive() {
      for (const id of ids) {
        assert.match(id, /^[a-f0-9]{64}$/);
        yield* decodeHome(get(id));
      }
    }
    const dest = path.join(root, revision);
    await mkdir(dest);
    await unpackHome(archive(), dest);
    const hash = createHash("sha256");
    for await (const block of packHome(dest)) hash.update(block);
    assert.equal(hash.digest("hex"), digest);
    process.stdout.write(
      `${revision} edit: ${written} encrypted bytes written, full restore verified\n`,
    );
  }
}
