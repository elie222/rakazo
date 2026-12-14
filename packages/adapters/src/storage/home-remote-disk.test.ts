import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  AdapterContext,
  HomeExportOptions,
  PortableFile,
  RemoteDiskMount,
  RemoteDiskProvider,
} from "@rakazo/adapter-kit";
import { SandboxFileTooLargeError } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeWorkspacePath } from "../computers/screens/computer-support.js";
import { createAgentHomeStore } from "./create-home-store.js";
import { LocalAgentHomeStore } from "./home.js";
import type { RemoteDiskHomeRecord, RemoteDiskHomeRecords } from "./home-remote-disk.js";
import { PrismaRemoteDiskHomeRecords, RemoteDiskAgentHomeStore } from "./home-remote-disk.js";
import { shouldSkipPortableWorkspaceFile } from "./workspace-save-policy.js";

function ctx(): AdapterContext {
  return {
    operationId: "op-test",
    traceId: "trace-test",
    spaceId: "space-test",
    userId: "user-test",
    signal: new AbortController().signal,
  };
}

class MemoryRemoteDiskProvider implements RemoteDiskProvider {
  readonly disks = new Map<
    string,
    {
      files: Map<string, { content: Uint8Array; executable?: boolean }>;
      tokens: Set<string>;
      createdAt?: Date;
    }
  >();
  readonly revoked: Array<{ diskId: string; tokenId: string }> = [];
  readonly deleted: string[] = [];
  failNextRevoke = false;
  private seq = 0;

  describe() {
    return {
      id: "archil",
      contractVersion: "1" as const,
      adapterVersion: "0.1.0",
      capabilities: { readStoppedFiles: true, crossProviderMount: true },
    };
  }

  async createDisk() {
    this.seq += 1;
    const diskId = `dsk-${this.seq}`;
    this.disks.set(diskId, { files: new Map(), tokens: new Set(), createdAt: new Date() });
    return { diskId };
  }

  async issueMount(diskId: string, request: { sessionId: string }): Promise<RemoteDiskMount> {
    const disk = this.disks.get(diskId);
    if (!disk) throw new Error("disk missing");
    const tokenId = `tok-${request.sessionId}-${disk.tokens.size + 1}`;
    disk.tokens.add(tokenId);
    return {
      diskId,
      tokenId,
      env: { ARCHIL_MOUNT_TOKEN: `secret-${tokenId}` },
      mountScript: "mount-stub",
      unmountScript: "unmount-stub",
    };
  }

  preflightScript() {
    return "preflight-stub";
  }

  checkMountedScript() {
    return "check-mounted-stub";
  }

  unmountScript() {
    return "unmount-stub";
  }

  async revokeMount(diskId: string, tokenId: string) {
    if (this.failNextRevoke) {
      this.failNextRevoke = false;
      throw new Error("transient revoke failure");
    }
    this.disks.get(diskId)?.tokens.delete(tokenId);
    this.revoked.push({ diskId, tokenId });
  }

  async deleteDisk(diskId: string) {
    this.disks.delete(diskId);
    this.deleted.push(diskId);
  }

  async listFiles(diskId: string, directory: string) {
    const disk = this.disks.get(diskId);
    if (!disk) return [];
    const normalized = normalizeWorkspacePath(directory);
    const prefix = normalized ? `${normalized}/` : "";
    const entries = new Map<string, { path: string; kind: "file" | "dir"; size: number }>();
    for (const [key, entry] of disk.files.entries()) {
      if (prefix && !key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      if (rest.includes("/")) {
        const dir = `${prefix}${rest.split("/")[0]}`;
        entries.set(dir, { path: dir, kind: "dir", size: 0 });
      } else {
        entries.set(key, { path: key, kind: "file", size: entry.content.byteLength });
      }
    }
    return [...entries.values()].sort((a, b) => a.path.localeCompare(b.path));
  }

  async listAllFilePaths(diskId: string, prefix: string) {
    const disk = this.disks.get(diskId);
    if (!disk) return [];
    const normalized = normalizeWorkspacePath(prefix);
    const clean = normalized ? `${normalized}/` : "";
    return [...disk.files.keys()].filter((key) => !clean || key.startsWith(clean));
  }

  async readFile(
    diskId: string,
    filePath: string,
    _context: AdapterContext,
    options?: { maxBytes?: number },
  ) {
    const key = normalizeWorkspacePath(filePath);
    const entry = key ? this.disks.get(diskId)?.files.get(key) : undefined;
    if (!entry) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    if (options?.maxBytes !== undefined && entry.content.byteLength > options.maxBytes) {
      throw new SandboxFileTooLargeError(options.maxBytes);
    }
    return entry.content;
  }

  async writeFile(diskId: string, file: PortableFile) {
    const key = normalizeWorkspacePath(file.path);
    if (!key) throw new Error("invalid path");
    this.disks
      .get(diskId)
      ?.files.set(key, { content: new Uint8Array(file.content), executable: file.executable });
  }

  async deleteFiles(diskId: string, paths: readonly string[]) {
    const disk = this.disks.get(diskId);
    if (!disk) return;
    for (const entry of paths) disk.files.delete(entry);
  }

  async *exportFiles(diskId: string, _context: AdapterContext, options?: HomeExportOptions) {
    const disk = this.disks.get(diskId);
    if (!disk) return;
    const dir = options?.directory ? normalizeWorkspacePath(options.directory) : "";
    const prefix = dir ? `${dir}/` : "";
    for (const [key, entry] of disk.files.entries()) {
      if (shouldSkipPortableWorkspaceFile(key)) continue;
      if (prefix && !key.startsWith(prefix)) continue;
      const relative = prefix ? key.slice(prefix.length) : key;
      if (!relative) continue;
      if (options?.skipHidden && relative.split("/")[0]?.startsWith(".")) continue;
      yield { path: relative, content: entry.content, executable: entry.executable };
    }
  }

  async *listOwnedDiskIds() {
    for (const [diskId, entry] of this.disks.entries()) {
      yield { diskId, createdAt: entry.createdAt };
    }
  }
}

class MemoryDiskRecords implements RemoteDiskHomeRecords {
  readonly rows = new Map<string, RemoteDiskHomeRecord>();
  failNextAttach = false;
  failNextSetMountToken = false;

  async load(homeKey: string) {
    return this.rows.get(homeKey);
  }

  async attach(homeKey: string, provider: string, diskId: string) {
    if (this.failNextAttach) {
      this.failNextAttach = false;
      return false;
    }
    if (this.rows.has(homeKey)) return false;
    this.rows.set(homeKey, { provider, diskId, mountTokenId: null });
    return true;
  }

  async setMountToken(
    homeKey: string,
    diskId: string,
    expectedTokenId: string | null,
    tokenId: string | null,
  ) {
    if (this.failNextSetMountToken) {
      this.failNextSetMountToken = false;
      return false;
    }
    const row = this.rows.get(homeKey);
    if (!row || row.diskId !== diskId || row.mountTokenId !== expectedTokenId) return false;
    row.mountTokenId = tokenId;
    return true;
  }

  async clearMountToken(homeKey: string, tokenId: string) {
    const row = this.rows.get(homeKey);
    if (row && row.mountTokenId === tokenId) row.mountTokenId = null;
  }

  async ownedDiskIds(diskIds: readonly string[]) {
    const owned = new Set<string>();
    for (const row of this.rows.values()) {
      if (diskIds.includes(row.diskId)) owned.add(row.diskId);
    }
    return owned;
  }
}

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeTempDir() {
  const dir = await mkdtemp(path.join(tmpdir(), "rakazo-remote-disk-"));
  tempDirs.push(dir);
  return dir;
}

describe("RemoteDiskAgentHomeStore", () => {
  it("hydrates a newly attached disk once from an existing local home store", async () => {
    const root = await makeTempDir();
    const legacy = new LocalAgentHomeStore(root);
    await legacy.writeFile("home-1", "shared/note.txt", "from-local", ctx());

    const disk = new MemoryRemoteDiskProvider();
    const records = new MemoryDiskRecords();
    const store = new RemoteDiskAgentHomeStore(root, disk, records, legacy);

    const diskId = await store.ensureDisk("home-1", ctx());
    expect(diskId).toBe("dsk-1");
    expect(await store.readFile("home-1", "shared/note.txt", ctx())).toBe("from-local");
  });

  it("aborts disk attachment and deletes the new disk when a migration upload fails", async () => {
    const root = await makeTempDir();
    const legacy = new LocalAgentHomeStore(root);
    await legacy.writeFile("home-1", "shared/a.txt", "one", ctx());
    await legacy.writeFile("home-1", "shared/b.txt", "two", ctx());

    const disk = new MemoryRemoteDiskProvider();
    const origWrite = disk.writeFile.bind(disk);
    disk.writeFile = async (diskId, file) => {
      if (file.path === "shared/a.txt") throw new Error("upload failed mid-stream");
      return origWrite(diskId, file);
    };
    const records = new MemoryDiskRecords();
    const store = new RemoteDiskAgentHomeStore(root, disk, records, legacy);

    await expect(store.ensureDisk("home-1", ctx())).rejects.toThrow("upload failed mid-stream");
    expect(records.rows.has("home-1")).toBe(false);
    expect(disk.deleted).toEqual(["dsk-1"]);
  });

  it("cleans up a duplicate disk when another caller wins the attach race", async () => {
    const root = await makeTempDir();
    const disk = new MemoryRemoteDiskProvider();
    const records = new MemoryDiskRecords();
    const store = new RemoteDiskAgentHomeStore(root, disk, records);

    records.failNextAttach = true;
    const originalAttach = records.attach.bind(records);
    records.attach = async (homeKey, provider, diskId) => {
      const result = await originalAttach(homeKey, provider, diskId);
      if (!result) {
        records.rows.set(homeKey, { provider, diskId: "dsk-winner", mountTokenId: null });
      }
      return result;
    };

    const resolved = await store.ensureDisk("home-1", ctx());
    expect(resolved).toBe("dsk-winner");
    expect(disk.deleted).toEqual(["dsk-1"]);

    // If attach throws an ambiguous DB error (commit may have landed), do not delete the disk.
    records.attach = async () => {
      throw new Error("connection reset after commit");
    };
    await expect(store.ensureDisk("home-2", ctx())).rejects.toThrow(
      "connection reset after commit",
    );
    expect(disk.deleted).toEqual(["dsk-1"]);
  });

  it("fails closed when prior token revocation or token recording fails", async () => {
    const root = await makeTempDir();
    const disk = new MemoryRemoteDiskProvider();
    const records = new MemoryDiskRecords();
    const store = new RemoteDiskAgentHomeStore(root, disk, records);

    const diskId = await store.ensureDisk("home-1", ctx());
    const first = await store.issueMount("home-1", diskId, "boat-1", ctx());

    // Failing to revoke the previous token must abort before minting a replacement.
    disk.failNextRevoke = true;
    await expect(store.issueMount("home-1", diskId, "daytona-2", ctx())).rejects.toThrow(
      "transient revoke failure",
    );
    expect(records.rows.get("home-1")?.mountTokenId).toBe(first.tokenId);

    // If the computer row vanished or changed concurrently before setMountToken, revoke the token.
    records.failNextSetMountToken = true;
    await expect(store.issueMount("home-1", diskId, "daytona-3", ctx())).rejects.toThrow(
      "Computer remote disk mount state changed concurrently",
    );
    expect(disk.disks.get(diskId)?.tokens.size).toBe(0);

    // Concurrent starts cannot leave two active tokens: CAS rejects the loser and revokes its token.
    const origSet = records.setMountToken.bind(records);
    records.setMountToken = async (homeKey, dId, expected, tokenId) => {
      records.rows.get(homeKey)!.mountTokenId = "tok-winner";
      return origSet(homeKey, dId, expected, tokenId);
    };
    await expect(store.issueMount("home-1", diskId, "daytona-race", ctx())).rejects.toThrow(
      "Computer remote disk mount state changed concurrently",
    );
    expect(disk.disks.get(diskId)?.tokens.size).toBe(0);
    expect(records.rows.get("home-1")?.mountTokenId).toBe("tok-winner");
  });

  it("atomically hydrates server-mounted local cache and removes stale files", async () => {
    const root = await makeTempDir();
    const disk = new MemoryRemoteDiskProvider();
    const records = new MemoryDiskRecords();
    const store = new RemoteDiskAgentHomeStore(root, disk, records);

    await store.writeFile("home-1", "shared/current.txt", "fresh", ctx());
    const localDir = store.pathFor("home-1");
    await mkdir(path.join(localDir, "shared"), { recursive: true });
    await writeFile(path.join(localDir, "shared/deleted.txt"), "stale");

    await store.hydrate("home-1", ctx());
    expect(await readFile(path.join(localDir, "shared/current.txt"), "utf8")).toBe("fresh");
    await expect(readFile(path.join(localDir, "shared/deleted.txt"), "utf8")).rejects.toMatchObject(
      { code: "ENOENT" },
    );
  });

  it("commits staged files for non-FUSE sandboxes and removes stale files and deleted bot folders", async () => {
    const root = await makeTempDir();
    const disk = new MemoryRemoteDiskProvider();
    const records = new MemoryDiskRecords();
    const store = new RemoteDiskAgentHomeStore(root, disk, records);

    const staging1 = await makeTempDir();
    await mkdir(path.join(staging1, "bots/bot-a"), { recursive: true });
    await writeFile(path.join(staging1, "bots/bot-a/a.txt"), "hello");
    await writeFile(path.join(staging1, "keep.txt"), "v1");
    await store.commit("home-1", staging1, ctx());

    expect(await store.readFile("home-1", "bots/bot-a/a.txt", ctx())).toBe("hello");

    // Files inside valid CACHEDIR.TAG subdirectories are preserved, while invalid tags are pruned.
    await store.writeFile(
      "home-1",
      "my-cache/CACHEDIR.TAG",
      "Signature: 8a477f597d28d172789f06886806bc55",
      ctx(),
    );
    await store.writeFile("home-1", "my-cache/data.bin", "keep-cache", ctx());
    await store.writeFile("home-1", "fake-cache/CACHEDIR.TAG", "not-a-valid-signature", ctx());
    await store.writeFile("home-1", "fake-cache/deleted.txt", "should-delete", ctx());

    const staging2 = await makeTempDir();
    await writeFile(path.join(staging2, "keep.txt"), "v2");
    await store.commit("home-1", staging2, ctx());

    expect(await store.readFile("home-1", "keep.txt", ctx())).toBe("v2");
    expect(await store.readFile("home-1", "my-cache/data.bin", ctx())).toBe("keep-cache");
    expect(
      await store.readStoppedFile("home-1", "fake-cache/deleted.txt", ctx(), { maxBytes: 100 }),
    ).toBeUndefined();
    expect(
      await store.readStoppedFile("home-1", "bots/bot-a/a.txt", ctx(), { maxBytes: 100 }),
    ).toBeUndefined();

    await store.writeFile("home-1", "bots/bot-b/secret.txt", "bye", ctx());
    await store.removeFolders("home-1", "bots", ["bot-b"]);
    expect(await store.list("home-1", "bots", ctx())).toEqual([]);
  });

  it("waits for in-flight uploads to settle on a failed commit before a later commit writes", async () => {
    const root = await makeTempDir();
    const disk = new MemoryRemoteDiskProvider();
    const records = new MemoryDiskRecords();
    const store = new RemoteDiskAgentHomeStore(root, disk, records);

    const staging1 = await makeTempDir();
    await writeFile(path.join(staging1, "a.txt"), "fail-me");
    await writeFile(path.join(staging1, "b.txt"), "stale-bytes");

    const slowEntered = deferred<void>();
    const releaseSlow = deferred<void>();
    let slowSettled = false;
    const origWrite = disk.writeFile.bind(disk);
    disk.writeFile = async (diskId, file) => {
      if (file.path === "a.txt") throw new Error("first upload failed");
      if (file.path === "b.txt" && Buffer.from(file.content).toString("utf8") === "stale-bytes") {
        slowEntered.resolve();
        await releaseSlow.promise;
        slowSettled = true;
      }
      return origWrite(diskId, file);
    };

    const firstCommit = store.commit("home-1", staging1, ctx());
    await slowEntered.promise;
    releaseSlow.resolve();
    await expect(firstCommit).rejects.toThrow("first upload failed");
    expect(slowSettled).toBe(true);
  });

  it("preserves Computer.updatedAt in PrismaRemoteDiskHomeRecords so lifecycle claims stay valid", async () => {
    const claimStamp = new Date("2026-01-01T00:00:00.000Z");
    const row = {
      id: "comp-1",
      homeKey: "home-1",
      updatedAt: claimStamp,
      homeDiskProvider: null as string | null,
      homeDiskId: null as string | null,
      homeDiskMountTokenId: null as string | null,
    };
    const updateCalls: Array<{ where: Record<string, unknown>; data: Record<string, unknown> }> =
      [];
    const fakePrisma = {
      computer: {
        findUnique: async () => ({ ...row }),
        updateMany: async (args: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          updateCalls.push(args);
          if (args.where.updatedAt !== row.updatedAt) return { count: 0 };
          Object.assign(row, args.data);
          return { count: 1 };
        },
      },
    } as unknown as PrismaClient;

    const records = new PrismaRemoteDiskHomeRecords(fakePrisma);
    expect(await records.attach("home-1", "archil", "dsk-1")).toBe(true);
    expect(await records.setMountToken("home-1", "dsk-1", null, "tok-1")).toBe(true);
    await records.clearMountToken("home-1", "tok-1");
    expect(updateCalls).toHaveLength(3);
    for (const call of updateCalls) {
      expect(call.where.updatedAt).toBe(claimStamp);
      expect(call.data.updatedAt).toBe(claimStamp);
    }
    expect(row.updatedAt).toBe(claimStamp);
  });

  it("stops deleting orphan disks when the worker shuts down", async () => {
    const stop = new AbortController();
    class Disk extends MemoryRemoteDiskProvider {
      override async deleteDisk(id: string) {
        await super.deleteDisk(id);
        stop.abort();
      }
    }
    const disk = new Disk();
    const store = new RemoteDiskAgentHomeStore(await makeTempDir(), disk, new MemoryDiskRecords());
    await disk.createDisk();
    await disk.createDisk();
    const now = Date.now() + 48 * 60 * 60_000;
    await expect(store.sweep(now, stop.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(disk.disks.size).toBe(1);
  });

  it("sweeps only stale unowned disks with known age and leaves remote disk intact until DB row is gone", async () => {
    const root = await makeTempDir();
    const disk = new MemoryRemoteDiskProvider();
    const records = new MemoryDiskRecords();
    const store = new RemoteDiskAgentHomeStore(root, disk, records);

    const ownedDiskId = await store.ensureDisk("home-1", ctx());
    const orphanOld = await disk.createDisk();
    const orphanFresh = await disk.createDisk();
    const orphanUnknownAge = await disk.createDisk();
    const now = Date.now();
    disk.disks.get(orphanOld.diskId)!.createdAt = new Date(now - 48 * 60 * 60_000);
    disk.disks.get(orphanFresh.diskId)!.createdAt = new Date(now - 60_000);
    disk.disks.get(orphanUnknownAge.diskId)!.createdAt = undefined;

    expect(await store.sweep(now)).toBe(1);
    expect(disk.disks.has(orphanOld.diskId)).toBe(false);
    expect(disk.disks.has(orphanFresh.diskId)).toBe(true);
    expect(disk.disks.has(orphanUnknownAge.diskId)).toBe(true);
    expect(disk.disks.has(ownedDiskId)).toBe(true);

    // remove() clears local cache only; the remote disk stays until the DB row deletion commits.
    await store.remove("home-1");
    expect(disk.disks.has(ownedDiskId)).toBe(true);
  });

  it("preserves unsaved Docker local cache across restarts after markHostCacheRevision while remote commits still overwrite stale caches", async () => {
    const root = await makeTempDir();
    const disk = new MemoryRemoteDiskProvider();
    const records = new MemoryDiskRecords();
    class ReadOnlyMarkerStore extends RemoteDiskAgentHomeStore {
      protected override async touchRevision() {
        throw new Error("read-only marker");
      }
    }
    const store = new ReadOnlyMarkerStore(root, disk, records);

    const staging = await makeTempDir();
    await writeFile(path.join(staging, "notes.txt"), "saved-v1");
    const rev1 = await store.commit("home-1", staging, ctx());
    records.rows.get("home-1")!.homeRevision = rev1;
    await mkdir(store.pathFor("home-1"), { recursive: true });
    await writeFile(path.join(store.pathFor("home-1"), "notes.txt"), "unsaved-local");
    await store.markHostCacheRevision("home-1", rev1);

    // Docker restart with matching revision preserves unsaved local edits.
    await store.hydrate("home-1", ctx());
    expect(await readFile(path.join(store.pathFor("home-1"), "notes.txt"), "utf8")).toBe(
      "unsaved-local",
    );

    // A remote sandbox commit advances homeRevision without updating this host's marker.
    const remoteStaging = await makeTempDir();
    await writeFile(path.join(remoteStaging, "notes.txt"), "remote-v2");
    const rev2 = await store.commit("home-1", remoteStaging, ctx());
    records.rows.get("home-1")!.homeRevision = rev2;

    await store.hydrate("home-1", ctx());
    expect(await readFile(path.join(store.pathFor("home-1"), "notes.txt"), "utf8")).toBe(
      "remote-v2",
    );
  });

  it("evicts local cache only when a remote disk is attached, preserving unmigrated local homes", async () => {
    const root = await makeTempDir();
    const disk = new MemoryRemoteDiskProvider();
    const legacy = new LocalAgentHomeStore(root);
    const records = new MemoryDiskRecords();
    const store = new RemoteDiskAgentHomeStore(root, disk, records, legacy);

    // Unmigrated imported home (no remote disk yet) must not be evicted and must still migrate.
    await mkdir(store.pathFor("home-1"), { recursive: true });
    await writeFile(path.join(store.pathFor("home-1"), "imported.txt"), "from-import");
    await store.evictLocalCache("home-1");
    expect(await readFile(path.join(store.pathFor("home-1"), "imported.txt"), "utf8")).toBe(
      "from-import",
    );

    const diskId = await store.ensureDisk("home-1", ctx());
    expect(await disk.listAllFilePaths(diskId, "")).toEqual(["imported.txt"]);

    // Once attached to a remote disk, evictLocalCache clears the local cache cleanly so retention
    // clearing homeDiskId afterward leaves nothing on disk to resurrect.
    await store.evictLocalCache("home-1");
    await expect(
      readFile(path.join(store.pathFor("home-1"), "imported.txt"), "utf8"),
    ).rejects.toThrow();

    records.rows.delete("home-1");
    const freshDiskId = await store.ensureDisk("home-1", ctx());
    expect(await disk.listAllFilePaths(freshDiskId, "")).toEqual([]);
  });

  it("wires RemoteDiskAgentHomeStore from createAgentHomeStore when REMOTE_DISK_PROVIDER=archil", async () => {
    const root = await makeTempDir();
    const store = createAgentHomeStore(root, {} as PrismaClient, {
      REMOTE_DISK_PROVIDER: "archil",
      REMOTE_DISK_API_KEY: "arc_test",
    });
    expect(store).toBeInstanceOf(RemoteDiskAgentHomeStore);
    expect(store.describe().id).toBe("remote-disk:archil");

    const localOverride = createAgentHomeStore(root, {} as PrismaClient, {
      HOME_STORAGE: "local",
      REMOTE_DISK_PROVIDER: "archil",
      REMOTE_DISK_API_KEY: "arc_test",
    });
    expect(localOverride).not.toBeInstanceOf(RemoteDiskAgentHomeStore);
  });
});
