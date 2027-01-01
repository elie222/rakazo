import { createHash } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { ObjectStorage } from "@rakazo/adapter-kit";
import type { ContentKeyRing, PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { z } from "zod";
import { artifactObjectKey } from "./artifact-store-factory.js";
import { blockOwners, partKey, readBlockIndex } from "./home-incremental.js";
import { downloadObject, objectKey } from "./home-object.js";
import type { StoredHome } from "./home-records.js";
import { PrismaAgentHomeRecords } from "./home-records.js";
import { storedHomeRevisions } from "./home-versions.js";

export async function backupKeys(
  prisma: PrismaClient,
  ring: ContentKeyRing,
  storage: ObjectStorage,
) {
  const keys = new Set<string>();
  const homes = await runAsSystem("identify remote files for a deployment backup", async () => {
    const files = {
      where: { storageKey: { startsWith: "object:" } },
      select: { storageKey: true, spaceId: true },
    };
    for (const rows of [
      await prisma.artifact.findMany(files),
      await prisma.pageImage.findMany(files),
    ]) {
      for (const row of rows) keys.add(artifactObjectKey(row.storageKey, row.spaceId));
    }
    const computers = await prisma.computer.findMany({
      where: { homeStorageId: { not: null } },
      select: { homeStorageId: true, homeKey: true },
    });
    return new Map(computers.map((row) => [row.homeStorageId!, row.homeKey]));
  });
  const records = new PrismaAgentHomeRecords(prisma, ring);
  for (const [id, revisions] of await storedHomeRevisions(prisma, [...homes.keys()])) {
    let stored: StoredHome | undefined;
    for (const revision of revisions) {
      keys.add(objectKey(id, revision));
      const owners = blockOwners(revision);
      if (!owners) continue;
      stored ??= await records.load(homes.get(id)!);
      if (stored?.storageId !== id) throw new Error("Computer home changed during backup");
      const parts = await readBlockIndex(downloadObject(storage, stored, revision));
      for (const part of parts) keys.add(partKey(stored, owners, part));
    }
  }
  return keys;
}

const entry = z.object({
  key: z
    .string()
    .regex(/^(homes|artifacts)\/[^/]+\/[^/]+(?:\/[^/]+\/[^/]+)?$/)
    .refine(
      (key) => !key.includes("\\") && !key.split("/").some((part) => part === "." || part === ".."),
    ),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

async function digest(source: AsyncIterable<Uint8Array>) {
  const hash = createHash("sha256");
  for await (const chunk of source) hash.update(chunk);
  return hash.digest("hex");
}

export async function backupObjects(storage: ObjectStorage, keys: Set<string>, directory: string) {
  const entries = [];
  for (const key of keys) {
    const hash = createHash("sha256");
    async function* content() {
      for await (const chunk of storage.get(key)) {
        hash.update(chunk);
        yield chunk;
      }
    }
    await pipeline(
      content(),
      createWriteStream(join(directory, String(entries.length)), { flags: "wx", mode: 0o600 }),
    );
    entries.push(entry.parse({ key, sha256: hash.digest("hex") }));
  }
  const manifest = JSON.stringify(entries);
  await writeFile(join(directory, "manifest.json"), manifest, { flag: "wx", mode: 0o600 });
  return createHash("sha256").update(manifest).digest("hex");
}

export async function restoreObjects(
  storage: Pick<ObjectStorage, "list" | "get"> & {
    putIfAbsent(key: string, body: AsyncIterable<Uint8Array>): Promise<void>;
  },
  directory: string,
  expected: string,
) {
  const manifest = await readFile(join(directory, "manifest.json"), {
    flag: constants.O_RDONLY | constants.O_NOFOLLOW,
  });
  if (createHash("sha256").update(manifest).digest("hex") !== expected)
    throw new Error("Object manifest does not match the database backup");
  const entries = z.array(entry).parse(JSON.parse(manifest.toString()));
  const pending = new Map<string, number>();
  async function* file(index: number) {
    const handle = await open(
      join(directory, String(index)),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      if (!(await handle.stat()).isFile()) throw new Error("Invalid backup object file");
      yield* handle.createReadStream({ autoClose: false });
    } finally {
      await handle.close();
    }
  }
  for (const [index, { key, sha256 }] of entries.entries()) {
    if (pending.has(key) || (await digest(file(index))) !== sha256)
      throw new Error("Invalid object backup");
    pending.set(key, index);
  }
  // Check all collisions before creating anything. The conditional write also covers races.
  for (const prefix of ["homes/", "artifacts/"]) {
    for await (const { key } of storage.list(prefix)) {
      const index = pending.get(key);
      if (index === undefined) continue;
      if ((await digest(storage.get(key))) !== entries[index]!.sha256)
        throw new Error("Refusing to replace different object contents");
      pending.delete(key);
    }
  }
  for (const [key, index] of pending) {
    await storage.putIfAbsent(key, file(index));
    if ((await digest(storage.get(key))) !== entries[index]!.sha256)
      throw new Error("Restored object failed verification");
  }
}
