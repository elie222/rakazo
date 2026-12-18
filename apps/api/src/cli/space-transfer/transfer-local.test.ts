import { randomBytes, randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { EncryptedSecretStore } from "@rakazo/adapters";
import { decryptText, LocalKeyProvider, openArtifact, sealArtifact } from "@rakazo/db";
import { expect, it } from "vitest";
import { BundleWriter, readBundle } from "./transfer-bundle.js";
import { TransferFiles } from "./transfer-files.js";
import { DestinationSeals, SealTranslator } from "./transfer-keys.js";
import { LocalRehearsal } from "./transfer-local.js";
import type { Row } from "./transfer-selection.js";

const spaceId = "space";
const signal = new AbortController().signal;
function setup(root: string) {
  const destination = new DestinationSeals({
    encryptionKey: randomBytes(32).toString("hex"),
    masterKeys: "",
  });
  const spaceKeys = new LocalKeyProvider([{ id: "source", key: randomBytes(32) }]);
  const seals = new SealTranslator(
    { spaceKeys, secrets: new EncryptedSecretStore(randomBytes(32).toString("hex")) },
    destination,
    signal,
  );
  const local = new LocalRehearsal(root, seals, signal);
  return { local, files: new TransferFiles(root, local), seals, spaceKeys, destination };
}

it.each([false, true])(
  "seals a shared page image and home for a rehearsal (encrypted source: %s)",
  async (encrypted) => {
    using data = mkdtempDisposableSync(join(tmpdir(), "transfer-"));
    const { local, files, seals, spaceKeys, destination } = setup(data.path);
    const source = { id: "key", spaceId, version: 1, key: randomBytes(32) };
    const id = randomUUID();
    const bytes = Buffer.from("picture");
    const disk = encrypted ? await buffer(sealArtifact(source, id, Readable.from([bytes]))) : bytes;
    mkdirSync(join(data.path, "artifacts", spaceId), { recursive: true });
    const file = join(data.path, "artifacts", spaceId, id);
    writeFileSync(file, disk);
    mkdirSync(join(data.path, "homes", "bot"), { recursive: true });
    writeFileSync(join(data.path, "homes", "bot", "notes.txt"), "home contents");
    const image = { spaceId, storageKey: id };
    const artifact = { ...image };
    const pc: Row = { id: "pc", homeKey: "bot", spaceId };
    files.add("artifacts", artifact);
    files.add("page_images", image);
    files.add("computers", pc);
    const keyRow = {
      id: source.id,
      spaceId,
      version: 1,
      ...(await spaceKeys.wrap(source.key, source)),
    };
    if (encrypted) files.add("space_keys", keyRow);
    await files.resolve(undefined);
    await local.translate("artifacts", artifact);
    await local.translate("page_images", image);
    await local.translate("computers", pc);
    expect(image.storageKey).toEqual(artifact.storageKey);
    expect(image.storageKey).toMatch(/^object:/);
    expect(local.newKeys).toHaveLength(encrypted ? 0 : 1);
    const row = encrypted ? { ...keyRow, ...(await seals.spaceKey(keyRow)) } : local.newKeys[0]!;
    const key = {
      id: String(row.id),
      spaceId,
      version: 1,
      key: await destination.spaceKeys.unwrap(
        { masterKeyId: String(row.masterKeyId), wrappedKey: String(row.wrappedKey) },
        { spaceId, version: 1 },
      ),
    };
    const homeId = String(pc.homeStorageId);
    const homeKey = Buffer.from(
      decryptText(
        key,
        { table: "computers", column: "homeStorageKey", rowId: "pc", owner: homeId },
        String(pc.homeStorageKey),
      ),
      "base64",
    );
    const stream = new PassThrough();
    const writer = new BundleWriter(stream);
    await writer.header({
      schema: "s",
      spaceIds: [spaceId],
      keyCheck: "k",
      createdAt: "t",
      rehearsal: true,
    });
    await local.write(writer);
    await writer.end({ followUps: {} });
    stream.end();
    expect(writer.objects).toBe(2);
    for await (const record of readBundle(stream)) {
      if (record.kind !== "object") continue;
      if (record.key.startsWith("artifacts/")) {
        expect(record.key).toBe(`artifacts/${spaceId}/${image.storageKey.slice(7)}`);
        expect(await buffer(openArtifact(async () => key, image.storageKey, record.body))).toEqual(
          bytes,
        );
      } else {
        const suffix = `${homeId}/${pc.homeStorageRevision}`;
        expect(record.key).toBe(`homes/${suffix}`);
        const archive = await buffer(
          openArtifact(
            async () => ({ ...key, id: homeId, key: homeKey }),
            `home/${suffix}`,
            record.body,
          ),
        );
        expect(archive.toString()).toContain("home contents");
      }
    }
    expect(readFileSync(file)).toEqual(disk);
  },
);

it("refuses paths outside local storage and remote disks even in rehearsals", async () => {
  using data = mkdtempDisposableSync(join(tmpdir(), "transfer-"));
  const { local, files } = setup(data.path);
  expect(() => files.add("artifacts", { spaceId, storageKey: "../secret" })).toThrow();
  expect(() => files.add("page_images", { spaceId: "..", storageKey: randomUUID() })).toThrow();
  expect(() => files.add("computers", { homeKey: "../secret" })).toThrow();
  expect(() => files.add("computers", { homeDiskId: "remote" })).toThrow();
  mkdirSync(join(data.path, "homes"));
  const directory = join(data.path, "homes", "bot");
  mkdirSync(directory);
  const pc = { id: "pc", spaceId, homeKey: "bot" };
  files.add("computers", pc);
  await local.translate("computers", pc);
  renameSync(directory, join(data.path, "original"));
  symlinkSync(data.path, directory, "dir");
  await expect(local.write(new BundleWriter(new PassThrough()))).rejects.toThrow(
    "Invalid local home",
  );
});
