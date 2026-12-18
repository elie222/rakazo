import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AdapterContext } from "@rakazo/adapter-kit";
import type { SpaceKeyRecord, SpaceKeyStore } from "@rakazo/db";
import { ContentDecryptionError, ContentKeyRing, LocalKeyProvider } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalArtifactStore } from "./artifacts.js";

const context: AdapterContext = {
  spaceId: "space-1",
  userId: "person-1",
  traceId: "trace-1",
  operationId: "test",
  signal: new AbortController().signal,
};

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("LocalArtifactStore", () => {
  it("creates artifact files with owner-only permissions", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "rakazo-artifacts-"));
    dirs.push(root);
    const store = new LocalArtifactStore(root);

    const stored = await store.put(
      { name: "private.txt", mimeType: "text/plain", bytes: new TextEncoder().encode("private") },
      context,
    );

    const info = await stat(path.join(root, "artifacts", "space-1", stored.id));
    expect(info.mode & 0o777).toBe(0o600);
  });

  it("bounds regular plaintext reads at the exact length in a space with a dotted ID", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "rakazo-artifacts-"));
    dirs.push(root);
    const store = new LocalArtifactStore(root);
    const dottedSpace = { ...context, spaceId: "space.v1" };
    const bytes = new Uint8Array(132_000).fill(65);
    const { id } = await store.put(
      {
        name: "a.bin",
        mimeType: "application/octet-stream",
        bytes,
      },
      dottedSpace,
    );
    await expect(store.getBounded(id, dottedSpace, bytes.length)).resolves.toEqual(bytes);
    await expect(store.getBounded(id, dottedSpace, bytes.length - 1)).rejects.toThrow("limit");
  });

  it("rejects an aborted bounded read before opening the file", async () => {
    const store = new LocalArtifactStore("unused");
    await expect(
      store.getBounded(
        "00000000-0000-0000-0000-000000000000",
        { ...context, signal: AbortSignal.abort() },
        0,
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("refuses an artifact id that would leave the space directory", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "rakazo-artifacts-"));
    dirs.push(root);
    const store = new LocalArtifactStore(root);
    const outside = path.join("..", "..", "outside");

    await expect(store.get(outside, context)).rejects.toThrow("Invalid local artifact location");
    await expect(store.remove(outside, context)).rejects.toThrow("Invalid local artifact location");
    await expect(store.getStream(outside, context).next()).rejects.toThrow(
      "Invalid local artifact location",
    );
  });

  it("refuses to write into a space it could not read back", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "rakazo-artifacts-"));
    dirs.push(root);
    await expect(
      new LocalArtifactStore(root).put(
        { name: "a.txt", mimeType: "text/plain", bytes: new Uint8Array() },
        { ...context, spaceId: ".." },
      ),
    ).rejects.toThrow("Invalid local artifact location");
  });

  it.each([
    [1, "truncated"],
    [3, "grew"],
  ])("refuses a plaintext file resized to %i bytes during the read", async (size, reason) => {
    const root = await mkdtemp(path.join(tmpdir(), "rakazo-artifacts-"));
    dirs.push(root);
    const store = new LocalArtifactStore(root);
    const { id } = await store.put(
      { name: "file.txt", mimeType: "text/plain", bytes: new Uint8Array([65, 66]) },
      context,
    );
    const file = await open(path.join(root, "artifacts", context.spaceId, id), "r+");
    const prototype = Object.getPrototypeOf(file) as { stat(): Promise<Stats> };
    const originalStat = prototype.stat;
    const resizeAfterStat = vi.spyOn(prototype, "stat").mockImplementationOnce(async function (
      this: typeof file,
    ) {
      const info = await originalStat.call(this);
      await file.truncate(size);
      return info;
    });
    try {
      await expect(store.getBounded(id, context, 4)).rejects.toThrow(reason);
    } finally {
      resizeAfterStat.mockRestore();
      await file.close();
    }
  });

  it("does not follow a replacement symlink when reading an artifact", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "rakazo-artifacts-"));
    dirs.push(root);
    const store = new LocalArtifactStore(root);
    const stored = await store.put(
      { name: "private.txt", mimeType: "text/plain", bytes: new TextEncoder().encode("private") },
      context,
    );
    const file = path.join(root, "artifacts", "space-1", stored.id);
    const target = path.join(root, "outside.txt");
    await writeFile(target, "outside");
    await rm(file);
    await symlink(target, file);

    await expect(store.get(stored.id, context)).rejects.toThrow();
    await expect(store.getBounded(stored.id, context, 16)).rejects.toThrow();
  });
});

/** A key ring over in-memory keys; `withWrites` gives another ring over the same keys. */
function memoryKeys() {
  const rows: SpaceKeyRecord[] = [];
  const store: SpaceKeyStore = {
    forSpace: async (spaceId) => rows.filter((row) => row.spaceId === spaceId),
    byId: async (id) => rows.find((row) => row.id === id),
    insert: async (record) => {
      rows.push(record);
      return record;
    },
    rowContext: async () => undefined,
    sampleByMasterKey: async () => [],
  };
  const provider = new LocalKeyProvider([{ id: "a", key: randomBytes(32) }]);
  return Object.assign(new ContentKeyRing(provider, store), {
    withWrites: (encryptWrites: boolean) => new ContentKeyRing(provider, store, { encryptWrites }),
  });
}

describe("LocalArtifactStore with encryption off", () => {
  it("writes plaintext and still reads files sealed while encryption was on", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "rakazo-artifacts-"));
    dirs.push(root);
    const on = memoryKeys();
    const off = on.withWrites(false);
    const sealedBytes = new TextEncoder().encode("sealed while on");
    const sealed = await new LocalArtifactStore(root, on).put(
      { name: "on.txt", mimeType: "text/plain", bytes: sealedBytes },
      context,
    );
    const store = new LocalArtifactStore(root, off);
    const plain = await store.put(
      {
        name: "off.txt",
        mimeType: "text/plain",
        bytes: new TextEncoder().encode("plain while off"),
      },
      context,
    );
    expect(await readFile(path.join(root, "artifacts", "space-1", plain.id), "utf8")).toBe(
      "plain while off",
    );
    expect(new TextDecoder().decode(await store.get(sealed.id, context))).toBe("sealed while on");
    expect(await store.fileCounts()).toMatchObject({ sealed: 1, plaintext: 1 });

    // Switching back on seals new files and the migration seals the rest.
    const again = new LocalArtifactStore(root, on);
    expect(await again.rewriteFile("space-1", plain.id, "encrypt")).toBe("rewritten");
    expect(await again.fileCounts()).toMatchObject({ sealed: 2, plaintext: 0 });
    expect(new TextDecoder().decode(await again.get(plain.id, context))).toBe("plain while off");
  });
});

describe("LocalArtifactStore with content keys", () => {
  async function setup() {
    const root = await mkdtemp(path.join(tmpdir(), "rakazo-artifacts-"));
    dirs.push(root);
    const keys = memoryKeys();
    return { root, keys, store: new LocalArtifactStore(root, keys) };
  }

  it("stores ciphertext on disk and returns the original bytes", async () => {
    const { root, store } = await setup();
    const bytes = new Uint8Array(randomBytes(150_000));
    const stored = await store.put(
      { name: "a.bin", mimeType: "application/octet-stream", bytes },
      context,
    );
    const onDisk = await readFile(path.join(root, "artifacts", "space-1", stored.id));
    expect(onDisk.includes(Buffer.from(bytes.subarray(0, 64)))).toBe(false);
    expect(stored.hash).toBe(String(bytes.byteLength));
    expect(Buffer.from(await store.get(stored.id, context)).equals(Buffer.from(bytes))).toBe(true);
  });

  it("bounds sealed reads and requires the terminal tag at an exact segment boundary", async () => {
    const { root, store } = await setup();
    const bytes = new Uint8Array(128 * 1024).fill(65);
    const { id } = await store.put(
      {
        name: "sealed.bin",
        mimeType: "application/octet-stream",
        bytes,
      },
      context,
    );
    await expect(store.getBounded(id, context, bytes.length)).resolves.toEqual(bytes);
    await expect(store.getBounded(id, context, bytes.length - 1)).rejects.toThrow("limit");
    const file = path.join(root, "artifacts", "space-1", id);
    const onDisk = await readFile(file);
    await writeFile(file, onDisk.subarray(0, -1));
    await expect(store.getBounded(id, context, bytes.length)).rejects.toBeInstanceOf(
      ContentDecryptionError,
    );
    onDisk[onDisk.length - 1] = onDisk[onDisk.length - 1]! ^ 1;
    await writeFile(file, onDisk);
    await expect(store.getBounded(id, context, bytes.length)).rejects.toBeInstanceOf(
      ContentDecryptionError,
    );
  });

  it("reads legacy plaintext files and rewrites them in place", async () => {
    const { root, keys, store } = await setup();
    const legacy = await new LocalArtifactStore(root).put(
      {
        name: "old.txt",
        mimeType: "text/plain",
        bytes: new TextEncoder().encode("before encryption"),
      },
      context,
    );
    const file = path.join(root, "artifacts", "space-1", legacy.id);
    const read = async () => new TextDecoder().decode(await store.get(legacy.id, context));
    expect(await read()).toBe("before encryption");
    const files = [];
    for await (const entry of store.files()) files.push(entry);
    expect(files).toEqual([{ spaceId: "space-1", id: legacy.id }]);

    expect(await store.fileCounts()).toEqual({
      present: true,
      sealed: 0,
      plaintext: 1,
      abandoned: 0,
    });
    expect(await store.rewriteFile("space-1", legacy.id, "encrypt")).toBe("rewritten");
    expect(await store.rewriteFile("space-1", legacy.id, "encrypt")).toBe("unchanged");
    expect(await store.fileCounts()).toEqual({
      present: true,
      sealed: 1,
      plaintext: 0,
      abandoned: 0,
    });
    expect(await new LocalArtifactStore(path.join(root, "missing"), keys).fileCounts()).toEqual({
      present: false,
      sealed: 0,
      plaintext: 0,
      abandoned: 0,
    });
    expect((await readFile(file)).toString()).not.toContain("before encryption");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await read()).toBe("before encryption");

    await keys.rotate("space-1");
    expect(await store.rewriteFile("space-1", legacy.id, "encrypt")).toBe("unchanged");
    expect(await store.rewriteFile("space-1", legacy.id, "reencrypt")).toBe("rewritten");
    expect(await read()).toBe("before encryption");

    expect(await store.rewriteFile("space-1", legacy.id, "decrypt")).toBe("rewritten");
    expect((await readFile(file)).toString()).toBe("before encryption");
  });

  it("counts and removes temporary files an interrupted rewrite left behind", async () => {
    const { root, store } = await setup();
    const dir = path.join(root, "artifacts", "space-1");
    await mkdir(dir, { recursive: true });
    const leftover = path.join(dir, "file-1.sealing-abc");
    await writeFile(leftover, "plaintext from an interrupted decrypt");
    expect(await store.fileCounts()).toMatchObject({ plaintext: 0, abandoned: 1 });
    expect(await store.removeAbandoned()).toBe(0);
    expect(await store.removeAbandoned(0)).toBe(1);
    expect(await store.fileCounts()).toMatchObject({ abandoned: 0 });
  });

  it("treats a file removed since it was listed as unchanged", async () => {
    const { store } = await setup();
    expect(await store.rewriteFile("space-1", "already-deleted", "encrypt")).toBe("unchanged");
  });

  it("refuses a sealed file copied into another space", async () => {
    const { root, store } = await setup();
    const stored = await store.put(
      { name: "a.txt", mimeType: "text/plain", bytes: new TextEncoder().encode("space one") },
      context,
    );
    await mkdir(path.join(root, "artifacts", "space-2"), { recursive: true });
    await copyFile(
      path.join(root, "artifacts", "space-1", stored.id),
      path.join(root, "artifacts", "space-2", stored.id),
    );
    await expect(store.get(stored.id, { spaceId: "space-2" } as never)).rejects.toThrow(
      /another space/,
    );
  });

  it("refuses to serve a sealed file without keys or with a tampered body", async () => {
    const { root, store } = await setup();
    const stored = await store.put(
      { name: "a.txt", mimeType: "text/plain", bytes: new TextEncoder().encode("sealed") },
      context,
    );
    await expect(new LocalArtifactStore(root).get(stored.id, context)).rejects.toThrow(/encrypted/);
    const file = path.join(root, "artifacts", "space-1", stored.id);
    const sealed = await readFile(file);
    sealed[sealed.length - 1]! ^= 1;
    await writeFile(file, sealed);
    await expect(store.get(stored.id, context)).rejects.toThrow(/authentication/);
  });

  it("streams writes and reads for sealed and plaintext files and cleans up partial writes", async () => {
    const { root, store } = await setup();
    const parts = [new TextEncoder().encode("hello "), new TextEncoder().encode("streamed world")];
    const streamOf = async function* () {
      for (const part of parts) yield part;
    };
    const sealed = await store.putStream(
      { name: "clip.m4a", mimeType: "audio/mp4", bytes: streamOf() },
      { ...context, signal: new AbortController().signal },
    );
    expect(sealed.hash).toBe(String("hello streamed world".length));
    const readSealed: Uint8Array[] = [];
    for await (const chunk of store.getStream(sealed.id, {
      ...context,
      signal: new AbortController().signal,
    })) {
      readSealed.push(chunk);
    }
    expect(Buffer.concat(readSealed).toString()).toBe("hello streamed world");

    const plainStore = new LocalArtifactStore(root);
    const plain = await plainStore.putStream(
      { name: "note.txt", mimeType: "text/plain", bytes: streamOf() },
      { ...context, signal: new AbortController().signal },
    );
    const readPlain: Uint8Array[] = [];
    for await (const chunk of plainStore.getStream(plain.id, {
      ...context,
      signal: new AbortController().signal,
    })) {
      readPlain.push(chunk);
    }
    expect(Buffer.concat(readPlain).toString()).toBe("hello streamed world");

    const failing = async function* () {
      yield new TextEncoder().encode("partial");
      throw new Error("upload aborted");
    };
    await expect(
      store.putStream(
        { name: "broken.bin", mimeType: "application/octet-stream", bytes: failing() },
        { ...context, signal: new AbortController().signal },
      ),
    ).rejects.toThrow("upload aborted");
    const files: string[] = [];
    for await (const entry of store.files()) files.push(entry.id);
    expect(files.sort()).toEqual([plain.id, sealed.id].sort());
  });
});
