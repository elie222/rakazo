import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  AdapterContext,
  CommandRequest,
  ComputerRef,
  PortableFile,
  ProcessEvent,
  RemoteDiskMount,
  RemoteDiskProvider,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  RemoteDiskHomeRecord,
  RemoteDiskHomeRecords,
} from "../../storage/home-remote-disk.js";
import { RemoteDiskAgentHomeStore } from "../../storage/home-remote-disk.js";
import { checkpointComputerWorkspace, restoreComputerWorkspace } from "../computer-workspace.js";
import { RemoteDiskSandbox } from "./remote-disk-sandbox.js";

function ctx(): AdapterContext {
  return {
    operationId: "op-test",
    traceId: "trace-test",
    spaceId: "space-test",
    userId: "user-test",
    signal: new AbortController().signal,
  };
}

class StubRemoteDisk implements RemoteDiskProvider {
  readonly files = new Map<string, Uint8Array>();
  readonly issued: RemoteDiskMount[] = [];
  readonly revoked: Array<{ diskId: string; tokenId: string }> = [];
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
    return { diskId: `dsk-${this.seq}` };
  }

  async issueMount(diskId: string, request: { sessionId: string }): Promise<RemoteDiskMount> {
    const tokenId = `tok-${this.issued.length + 1}-${request.sessionId}`;
    const mount: RemoteDiskMount = {
      diskId,
      tokenId,
      env: { ARCHIL_MOUNT_TOKEN: `secret-${tokenId}` },
      mountScript: `MOUNT_DISK=${diskId}`,
      unmountScript: "UNMOUNT_DISK",
    };
    this.issued.push(mount);
    return mount;
  }

  unmountScript() {
    return "UNMOUNT_DISK";
  }

  async revokeMount(diskId: string, tokenId: string) {
    this.revoked.push({ diskId, tokenId });
  }

  async deleteDisk() {}
  async listFiles() {
    return [];
  }
  async listAllFilePaths() {
    return [...this.files.keys()];
  }
  async readFile(_diskId: string, filePath: string) {
    const bytes = this.files.get(filePath);
    if (!bytes) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return bytes;
  }
  async writeFile(_diskId: string, file: PortableFile) {
    this.files.set(file.path, file.content);
  }
  async deleteFiles() {}
  async *exportFiles() {}
}

class StubRecords implements RemoteDiskHomeRecords {
  readonly rows = new Map<string, RemoteDiskHomeRecord>();

  async load(homeKey: string) {
    return this.rows.get(homeKey);
  }
  async attach(homeKey: string, provider: string, diskId: string) {
    if (this.rows.has(homeKey)) return false;
    this.rows.set(homeKey, { provider, diskId, mountTokenId: null });
    return true;
  }
  async setMountToken(homeKey: string, diskId: string, tokenId: string | null) {
    const row = this.rows.get(homeKey);
    if (row && row.diskId === diskId) row.mountTokenId = tokenId;
  }
  async clearMountToken(homeKey: string, tokenId: string) {
    const row = this.rows.get(homeKey);
    if (row && row.mountTokenId === tokenId) row.mountTokenId = null;
  }
  async ownedDiskIds() {
    return new Set<string>();
  }
}

function makeInnerSandbox(options: {
  kind: string;
  mounted?: boolean;
  failMount?: boolean;
  withPageBrowser?: boolean;
}) {
  const executed: CommandRequest[] = [];
  let isMounted = options.mounted ?? false;
  const importWorkspace = vi.fn(async () => undefined);
  const exportWorkspace = vi.fn(async function* () {});
  const stop = vi.fn(async () => undefined);
  const destroy = vi.fn(async () => undefined);

  const inner: SandboxProvider = {
    describe: () => ({
      id: options.kind,
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {
        graphical: true,
        pty: true,
        snapshots: false,
        takeover: true,
        persistentHome: false,
      },
    }),
    provision: vi.fn(),
    prepare: vi.fn(async () => undefined),
    async *execute(_computer: ComputerRef, request: CommandRequest): AsyncIterable<ProcessEvent> {
      executed.push(request);
      const script = request.argv[3] ?? "";
      const arg = request.argv[5] ?? "";
      if (script.includes("mountpoint -q")) {
        yield { type: "exit", code: isMounted ? 0 : 1 };
        return;
      }
      if (arg.startsWith("MOUNT_DISK=")) {
        if (options.failMount) {
          yield { type: "stderr", data: "fuse missing\n" };
          yield { type: "exit", code: 1 };
          return;
        }
        isMounted = true;
        yield { type: "exit", code: 0 };
        return;
      }
      if (arg === "UNMOUNT_DISK") {
        isMounted = false;
        yield { type: "exit", code: 0 };
        return;
      }
      yield { type: "exit", code: 0 };
    },
    connectScreen: vi.fn(),
    sendInput: vi.fn(),
    observe: vi.fn(),
    act: vi.fn(),
    listFiles: vi.fn(),
    readFile: vi.fn(),
    writeFile: vi.fn(),
    exportWorkspace,
    importWorkspace,
    snapshot: vi.fn(),
    stop,
    destroy,
    ...(options.withPageBrowser ? { pageBrowser: vi.fn() } : {}),
  };

  return {
    inner,
    executed,
    importWorkspace,
    exportWorkspace,
    stop,
    destroy,
    getMounted: () => isMounted,
  };
}

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

async function setupStore() {
  const root = await mkdtemp(path.join(tmpdir(), "rakazo-remote-disk-sbx-"));
  tempDirs.push(root);
  const disk = new StubRemoteDisk();
  const records = new StubRecords();
  const home = new RemoteDiskAgentHomeStore(root, disk, records);
  return { root, disk, records, home };
}

describe("RemoteDiskSandbox", () => {
  it("mounts on prepare, skips tar restore/checkpoint, and switches cleanly from Boat to Daytona", async () => {
    const { disk, records, home } = await setupStore();

    // 1. Start on Boat
    const boat = makeInnerSandbox({ kind: "boat", withPageBrowser: true });
    const boatWrapped = new RemoteDiskSandbox(boat.inner, home);
    expect(boatWrapped.pageBrowser).toBeDefined();

    const boatRef: ComputerRef = {
      id: "c1",
      botId: "home-1",
      kind: "boat",
      providerRef: "sbx-boat",
    };
    await boatWrapped.prepare(boatRef, ctx());

    expect(boat.getMounted()).toBe(true);
    expect(disk.issued).toHaveLength(1);
    const boatToken = disk.issued[0]!.tokenId;
    // Mount command receives ARCHIL_MOUNT_TOKEN via env, never in argv.
    const mountCall = boat.executed.find((req) => req.argv[5]?.startsWith("MOUNT_DISK="));
    expect(mountCall?.env).toEqual({ ARCHIL_MOUNT_TOKEN: `secret-${boatToken}` });

    // Reconnect while already mounted skips remounting and keeps existing token.
    await boatWrapped.prepare(boatRef, ctx());
    expect(disk.issued).toHaveLength(1);

    // Mounted remote disk skips tar restore & checkpoint completely.
    await restoreComputerWorkspace(home, boatWrapped, "home-1", boatRef, ctx());
    expect(boat.importWorkspace).not.toHaveBeenCalled();

    const rev = await checkpointComputerWorkspace(home, boatWrapped, "home-1", boatRef, ctx());
    expect(rev).toMatch(/^rev-/);
    expect(boat.exportWorkspace).not.toHaveBeenCalled();

    // Stop flushes/unmounts before Boat stop and revokes the session token.
    await boatWrapped.stop(boatRef, ctx());
    expect(boat.getMounted()).toBe(false);
    expect(boat.stop).toHaveBeenCalledTimes(1);
    expect(disk.revoked).toContainEqual({ diskId: "dsk-1", tokenId: boatToken });
    expect(records.rows.get("home-1")?.mountTokenId).toBeNull();

    // 2. Switch immediately to Daytona: mounts the exact same diskId with zero tar import.
    const daytona = makeInnerSandbox({ kind: "daytona", withPageBrowser: false });
    const daytonaWrapped = new RemoteDiskSandbox(daytona.inner, home);
    expect(daytonaWrapped.pageBrowser).toBeUndefined();

    const daytonaRef: ComputerRef = {
      id: "c1",
      botId: "home-1",
      kind: "daytona",
      providerRef: "sbx-daytona",
    };
    await daytonaWrapped.prepare(daytonaRef, ctx());
    expect(daytona.getMounted()).toBe(true);
    expect(disk.issued).toHaveLength(2);
    expect(disk.issued[1]!.diskId).toBe("dsk-1");

    await restoreComputerWorkspace(home, daytonaWrapped, "home-1", daytonaRef, ctx());
    expect(daytona.importWorkspace).not.toHaveBeenCalled();
  });

  it("revokes the freshly issued token immediately if mount fails", async () => {
    const { disk, records, home } = await setupStore();
    const e2b = makeInnerSandbox({ kind: "e2b", failMount: true });
    const wrapped = new RemoteDiskSandbox(e2b.inner, home);
    const ref: ComputerRef = { id: "c1", botId: "home-1", kind: "e2b", providerRef: "sbx-e2b" };

    await expect(wrapped.prepare(ref, ctx())).rejects.toThrow("fuse missing");
    expect(disk.issued).toHaveLength(1);
    expect(disk.revoked).toEqual([{ diskId: "dsk-1", tokenId: disk.issued[0]!.tokenId }]);
    expect(records.rows.get("home-1")?.mountTokenId).toBeNull();
  });

  it("skips FUSE mount on non-FUSE providers while still serving stopped-file reads from the disk", async () => {
    const { disk, home } = await setupStore();
    await home.ensureDisk("home-1", ctx());
    disk.files.set("shared/report.txt", Buffer.from("stopped-ok"));

    const railway = makeInnerSandbox({ kind: "railway" });
    const wrapped = new RemoteDiskSandbox(railway.inner, home);
    const ref: ComputerRef = {
      id: "c1",
      botId: "home-1",
      kind: "railway",
      providerRef: "sbx-railway",
    };

    await wrapped.prepare(ref, ctx());
    expect(railway.executed).toHaveLength(0);
    expect(await wrapped.hasMountedHome(ref, ctx())).toBe(false);

    const bytes = await wrapped.readStoppedFile(ref, "shared/report.txt", ctx(), {
      maxBytes: 1024,
    });
    expect(Buffer.from(bytes!).toString("utf8")).toBe("stopped-ok");

    await wrapped.stop(ref, ctx());
    expect(railway.executed).toHaveLength(0);
    expect(disk.revoked).toHaveLength(0);
  });
});
