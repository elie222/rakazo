import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AdapterContext } from "@rakazo/adapter-kit";
import type { DataKey, PrismaClient } from "@rakazo/db";
import { isSealedArtifact } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MEETING_TRANSCRIPT_STORAGE_PREFIX } from "../meetings/meeting-transcript.js";
import {
  createArtifactStore,
  DeploymentArtifactStore,
  DIRECT_UPLOAD_MAX_OPEN,
  ObjectArtifactStore,
} from "./artifact-store-factory.js";
import type { ArtifactKeys } from "./artifacts.js";
import { LocalArtifactStore } from "./artifacts.js";
import { MemoryObjectStorage } from "./object-storage.test-support.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const context = (spaceId = "space-1"): AdapterContext => ({
  spaceId,
  userId: "user-1",
  operationId: "test",
  traceId: "test",
  signal: new AbortController().signal,
});
const artifact = (bytes = Buffer.from("private artifact")) => ({
  bytes,
  name: "file.bin",
  mimeType: "application/octet-stream",
});
function setup(encryptWrites = true) {
  const rows = new Map<string, DataKey>();
  const keys: ArtifactKeys = {
    encryptWrites,
    async current(spaceId) {
      const key = { id: `key-${spaceId}`, spaceId, version: 1, key: randomBytes(32) };
      if (!rows.has(key.id)) rows.set(key.id, key);
      return rows.get(key.id)!;
    },
    async byId(id) {
      const key = rows.get(id);
      if (!key) throw new Error("Unknown key");
      return key;
    },
  };
  const storage = new MemoryObjectStorage();
  return { keys, storage, store: new ObjectArtifactStore(storage, keys) };
}

describe("object artifacts", () => {
  it.each([0, 20, 200_000])("encrypts and reads %i bytes through another replica", async (size) => {
    const { store, keys, storage } = setup(false);
    const bytes = Buffer.alloc(size, 65);
    const saved = await store.put(artifact(bytes), context());
    const object = [...storage.objects.values()][0]!.bytes;
    expect(isSealedArtifact(object)).toBe(true);
    if (size) expect(object.includes(bytes)).toBe(false);
    const replica = new ObjectArtifactStore(storage, keys);
    expect(await replica.get(saved.id, context())).toEqual(new Uint8Array(bytes));
    await replica.remove(saved.id, context());
    expect(storage.objects.size).toBe(0);
    await replica.remove(saved.id, context());
  });

  it("rejects tampering, truncation and ciphertext copied to another artifact or space", async () => {
    const { store, keys, storage } = setup();
    const a = await store.put(artifact(Buffer.alloc(150_000, 65)), context());
    const b = await store.put(artifact(), context());
    const entries = [...storage.objects.entries()];
    const [aKey, aObject] = entries[0]!;
    const [bKey] = entries[1]!;
    const original = Buffer.from(aObject.bytes);
    aObject.bytes[aObject.bytes.length - 1] = aObject.bytes[aObject.bytes.length - 1]! ^ 1;
    await expect(store.get(a.id, context())).rejects.toThrow();
    aObject.bytes = original.subarray(0, original.length - 1);
    await expect(store.get(a.id, context())).rejects.toThrow();
    storage.objects.set(bKey, { ...aObject, bytes: original });
    await expect(store.get(b.id, context())).rejects.toThrow();
    await keys.current("space-2");
    storage.objects.set(aKey.replace("space-1", "space-2"), { ...aObject, bytes: original });
    await expect(store.get(a.id, context("space-2"))).rejects.toThrow();
  });

  it("keeps legacy local artifacts readable and writes new ones to object storage", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "artifact-routing-"));
    dirs.push(root);
    const local = new LocalArtifactStore(root);
    const old = await local.put(artifact(), context());
    const { store: remote, storage } = setup();
    const routed = new DeploymentArtifactStore(local, remote);
    expect(await routed.get(old.id, context())).toEqual(new Uint8Array(artifact().bytes));
    const saved = await routed.put(artifact(), context());
    expect(saved.id).toMatch(/^object:/);
    expect(storage.objects.size).toBe(1);
    // The data directory stays free of new artifacts, so a replica's own scratch directory suffices.
    expect(await readdir(path.join(root, "artifacts", context().spaceId))).toEqual([old.id]);
    // Taking away the bucket must fail explicitly, never silently read another backend.
    await expect(new DeploymentArtifactStore(local).get(saved.id, context())).rejects.toThrow(
      "object storage",
    );
    await routed.remove(old.id, context());
    await expect(local.get(old.id, context())).rejects.toThrow();
  });

  it("does not fall back to an unbounded object or derived artifact read", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "artifact-routing-"));
    dirs.push(root);
    const local = new LocalArtifactStore(root);
    const { store: remote } = setup();
    const defaultRead = vi.spyOn(remote, "get");
    const router = new DeploymentArtifactStore(local, remote);
    const saved = await router.put(artifact(), context());
    await expect(router.getBounded(saved.id, context(), 32)).rejects.toThrow("bounded reads");
    await expect(
      router.getBounded(`${MEETING_TRANSCRIPT_STORAGE_PREFIX}fixture`, context(), 32),
    ).rejects.toThrow("Derived artifacts");
    expect(defaultRead).not.toHaveBeenCalled();
  });

  it("keeps local storage optional and refuses unencrypted object storage", () => {
    const db = {} as PrismaClient;
    expect(createArtifactStore("unused", db, {}).describe().id).toBe("local-artifacts");
    expect(() =>
      createArtifactStore("unused", db, {
        OBJECT_STORAGE_BUCKET: "fixture",
        OBJECT_STORAGE_ACCESS_KEY_ID: "fixture",
        OBJECT_STORAGE_SECRET_ACCESS_KEY: "fixture",
      }),
    ).toThrow("content encryption keys");
  });

  it("streams sealed artifacts through ObjectArtifactStore and DeploymentArtifactStore", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "artifact-stream-routing-"));
    dirs.push(root);
    const local = new LocalArtifactStore(root);
    const { store: remote } = setup();
    const router = new DeploymentArtifactStore(local, remote);
    const chunks = async function* () {
      yield new TextEncoder().encode("chunk-one-");
      yield new TextEncoder().encode("chunk-two");
    };
    const saved = await router.putStream(
      { name: "audio.m4a", mimeType: "audio/mp4", bytes: chunks() },
      context(),
    );
    expect(saved.id.startsWith("object:")).toBe(true);
    const out: Uint8Array[] = [];
    for await (const chunk of router.getStream(saved.id, context())) out.push(chunk);
    expect(Buffer.concat(out).toString()).toBe("chunk-one-chunk-two");
  });
});

function body(bytes: Buffer) {
  return (async function* () {
    yield bytes;
  })();
}

describe("direct uploads", () => {
  const signing = (storage: MemoryObjectStorage) =>
    Object.assign(storage, {
      signUpload: async (key: string, o: { size: number }) => ({
        url: `https://storage.test/${key}?size=${o.size}`,
        headers: { "Content-Type": "video/mp4" },
      }),
    });

  it("is unavailable when the storage cannot sign", () => {
    expect(setup().store.directUpload).toBeUndefined();
  });

  it("seals what the browser sent into an artifact and clears the upload", async () => {
    const storage = signing(new MemoryObjectStorage());
    const { keys } = setup();
    const store = new ObjectArtifactStore(storage, keys);
    const begun = await store.directUpload!.begin({ size: 3000, mimeType: "video/mp4" }, context());
    expect(begun.url).toContain(`uploads/space-1/user-1/${begun.uploadId}`);
    const bytes = Buffer.alloc(3000, 7);
    await storage.put(`uploads/space-1/user-1/${begun.uploadId}`, body(bytes));
    const done = await store.directUpload!.finish(begun.uploadId, context(), { maxBytes: 10_000 });
    expect(done.size).toBe(3000);
    expect(done.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect([...storage.objects.keys()]).toEqual([`artifacts/space-1/${done.id.slice(7)}`]);
    expect(isSealedArtifact([...storage.objects.values()][0]!.bytes)).toBe(true);
    expect(Buffer.from(await store.get(done.id, context()))).toEqual(bytes);
  });

  it("refuses a missing, oversize or another person's upload", async () => {
    const storage = signing(new MemoryObjectStorage());
    const { keys } = setup();
    const direct = new ObjectArtifactStore(storage, keys).directUpload!;
    const begun = await direct.begin({ size: 2000, mimeType: "video/mp4" }, context());
    await expect(direct.finish(begun.uploadId, context(), { maxBytes: 9 })).rejects.toThrow(
      /did not arrive/,
    );
    await storage.put(`uploads/space-1/user-1/${begun.uploadId}`, body(Buffer.alloc(2000)));
    await expect(
      direct.finish(begun.uploadId, { ...context(), userId: "user-2" }, { maxBytes: 9999 }),
    ).rejects.toThrow(/did not arrive/);
    await expect(direct.finish(begun.uploadId, context(), { maxBytes: 100 })).rejects.toThrow(
      /too large/,
    );
    expect(storage.objects.size).toBe(0);
    await expect(
      direct.begin({ size: 201 * 1024 * 1024, mimeType: "video/mp4" }, context()),
    ).rejects.toThrow(/outside/);
    expect(storage.objects.size).toBe(0);
  });

  it("rejects a file whose size is not the one it was given", async () => {
    const storage = signing(new MemoryObjectStorage());
    const direct = new ObjectArtifactStore(storage, setup().keys).directUpload!;
    const begun = await direct.begin({ size: 1000, mimeType: "video/mp4" }, context());
    await storage.put(`uploads/space-1/user-1/${begun.uploadId}`, body(Buffer.alloc(500)));
    await expect(direct.finish(begun.uploadId, context(), { maxBytes: 10_000 })).rejects.toThrow(
      /too large/,
    );
    expect([...storage.objects.keys()].some((key) => key.startsWith("artifacts/"))).toBe(false);
  });

  it("stops sealing when the staged object grows past the declared size", async () => {
    const storage = signing(new MemoryObjectStorage());
    const realGet = storage.get.bind(storage);
    storage.get = (key) =>
      key.endsWith(".reserved")
        ? realGet(key)
        : (async function* () {
            yield* realGet(key);
            yield Buffer.alloc(10_000);
          })();
    const direct = new ObjectArtifactStore(storage, setup().keys).directUpload!;
    const begun = await direct.begin({ size: 100, mimeType: "video/mp4" }, context());
    await storage.put(`uploads/space-1/user-1/${begun.uploadId}`, body(Buffer.alloc(100, 3)));
    await expect(direct.finish(begun.uploadId, context(), { maxBytes: 10_000 })).rejects.toThrow(
      /too large/,
    );
    expect([...storage.objects.keys()].some((key) => key.startsWith("artifacts/"))).toBe(false);
  });

  it("counts a file sent again to a finished address toward the open limit", async () => {
    const storage = signing(new MemoryObjectStorage());
    const direct = new ObjectArtifactStore(storage, setup().keys).directUpload!;
    const begun = await direct.begin({ size: 10, mimeType: "video/mp4" }, context());
    const key = `uploads/space-1/user-1/${begun.uploadId}`;
    await storage.put(key, body(Buffer.alloc(10)));
    await direct.finish(begun.uploadId, context(), { maxBytes: 10_000 });
    // The signed address stays usable for the rest of its hour, so the file can reappear.
    await storage.put(key, body(Buffer.alloc(10)));
    for (let index = 0; index < DIRECT_UPLOAD_MAX_OPEN - 1; index += 1) {
      await direct.begin({ size: 10, mimeType: "video/mp4" }, context());
    }
    await expect(direct.begin({ size: 10, mimeType: "video/mp4" }, context())).rejects.toThrow(
      /unfinished uploads/,
    );
  });

  it("refuses another upload while too many are unfinished, and drops expired ones", async () => {
    const storage = signing(new MemoryObjectStorage());
    const direct = new ObjectArtifactStore(storage, setup().keys).directUpload!;
    const ids: string[] = [];
    for (let index = 0; index < DIRECT_UPLOAD_MAX_OPEN; index += 1) {
      ids.push((await direct.begin({ size: 10, mimeType: "video/mp4" }, context())).uploadId);
    }
    await expect(direct.begin({ size: 10, mimeType: "video/mp4" }, context())).rejects.toThrow(
      /unfinished uploads/,
    );
    const expired = `uploads/space-1/user-1/${ids[0]}.reserved`;
    storage.objects.get(expired)!.lastModified = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await expect(
      direct.begin({ size: 10, mimeType: "video/mp4" }, context()),
    ).resolves.toMatchObject({ uploadId: expect.any(String) });
    expect(storage.objects.has(expired)).toBe(false);
  });
});
