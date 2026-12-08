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
import type { PrismaClient } from "@rakazo/db";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeWorkspacePath } from "../computers/screens/computer-support.js";
import { LocalAgentHomeStore } from "./home.js";
import { createAgentHomeStore } from "./home-object-store.js";
import type { RemoteDiskHomeRecord, RemoteDiskHomeRecords } from "./home-remote-disk.js";
import { RemoteDiskAgentHomeStore } from "./home-remote-disk.js";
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

    const staging2 = await makeTempDir();
    await writeFile(path.join(staging2, "keep.txt"), "v2");
    await store.commit("home-1", staging2, ctx());

    expect(await store.readFile("home-1", "keep.txt", ctx())).toBe("v2");
    expect(
      await store.readStoppedFile("home-1", "bots/bot-a/a.txt", ctx(), { maxBytes: 100 }),
    ).toBeUndefined();

    await store.writeFile("home-1", "bots/bot-b/secret.txt", "bye", ctx());
    await store.removeFolders("home-1", "bots", ["bot-b"]);
    expect(await store.list("home-1", "bots", ctx())).toEqual([]);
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

    expect(await store.sweep(now, ctx())).toBe(1);
    expect(disk.disks.has(orphanOld.diskId)).toBe(false);
    expect(disk.disks.has(orphanFresh.diskId)).toBe(true);
    expect(disk.disks.has(orphanUnknownAge.diskId)).toBe(true);
    expect(disk.disks.has(ownedDiskId)).toBe(true);

    // remove() clears local cache only; the remote disk stays until the DB row deletion commits.
    await store.remove("home-1");
    expect(disk.disks.has(ownedDiskId)).toBe(true);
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
