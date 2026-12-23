import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ObjectStorage } from "@rakazo/adapter-kit";
import { hashHomeArchive, packHome, unpackHome } from "../../../storage/home-archive.js";
import { downloadHome, planHomeBlocks, uploadHome } from "../../../storage/home-object.js";
import type { StoredHome } from "../../../storage/home-records.js";

// Exercise the same encrypted object format in a disposable local directory.
export async function checkBoatBlocks(root: string, saved: string, edit: () => Promise<void>) {
  const stored: StoredHome = {
    storageId: "fixture",
    revision: null,
    restoreId: null,
    key: { id: "fixture", spaceId: "fixture", version: 1, key: randomBytes(32) },
  };
  const file = (id: string) => path.join(root, createHash("sha256").update(id).digest("hex"));
  const ids: string[] = [];
  const storage: Pick<ObjectStorage, "put" | "get" | "list" | "delete"> = {
    put: async (id, body) => {
      await writeFile(file(id), body, { flag: "wx" });
      ids.push(id);
    },
    async *list(prefix) {
      for (const key of ids) if (key.startsWith(prefix)) yield { key, lastModified: new Date() };
    },
    get: (id) => createReadStream(file(id)),
    delete: async () => {},
  };
  const save = async (label: string, directory = saved) => {
    const plan = await planHomeBlocks(storage, stored, stored.revision, directory);
    const { revision } = plan;
    const hash = createHash("sha256");
    const { bytes } = await uploadHome(
      storage,
      stored,
      plan,
      hashHomeArchive(packHome(directory), hash),
      true,
    );
    stored.revision = revision;
    return { label, revision, written: bytes, digest: hash.digest("hex") };
  };
  // The payload arrives after the first backup of the day.
  const empty = path.join(root, "empty-baseline");
  await mkdir(empty);
  await save("initial", empty);
  const before = await save("before");
  await edit();
  const after = await save("after");
  assert.ok(after.written < 1024 * 1024, "unchanged payload was uploaded again");
  assert.notEqual(before.digest, after.digest);
  const restore = async (dest: string, { label, revision, written, digest }: typeof after) => {
    await mkdir(dest);
    await unpackHome(downloadHome(storage, stored, revision), dest);
    const hash = createHash("sha256");
    for await (const block of packHome(dest)) hash.update(block);
    assert.equal(hash.digest("hex"), digest);
    process.stdout.write(
      `${label} edit: ${written} encrypted bytes written, full restore verified\n`,
    );
  };
  await restore(path.join(root, before.label), before);
  return async (dest: string) => {
    await restore(dest, after);
    return after.digest;
  };
}
