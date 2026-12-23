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
import { SandboxPausedError } from "./sandbox-errors.js";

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

  preflightScript() {
    return "PREFLIGHT_CHECK";
  }

  checkMountedScript() {
    return "CHECK_MOUNTED";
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
  async setMountToken(
    homeKey: string,
    diskId: string,
    expectedTokenId: string | null,
    tokenId: string | null,
  ) {
    const row = this.rows.get(homeKey);
    if (!row || row.diskId !== diskId || row.mountTokenId !== expectedTokenId) return false;
    row.mountTokenId = tokenId;
    return true;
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
  hasLocalFiles?: boolean;
  failPreflight?: boolean;
  failMount?: boolean;
  failUnmount?: boolean;
  failProbe?: boolean;
  failStop?: boolean;
  sleeping?: boolean;
  withPageBrowser?: boolean;
  withOwnsReference?: boolean;
  fallbackStoppedFile?: Uint8Array;
  onStop?: () => Promise<void> | void;
}) {
  const executed: CommandRequest[] = [];
  let isMounted = options.mounted ?? false;
  const importWorkspace = vi.fn(async () => undefined);
  const exportWorkspace = vi.fn(async function* () {});
  const stop = vi.fn(async () => {
    await options.onStop?.();
    if (options.failStop) throw new Error("provider refused stop");
  });
  const destroy = vi.fn(async () => undefined);
  const readStoppedFile = vi.fn(async () => options.fallbackStoppedFile);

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
      if (script === "pwd -P") {
        yield { type: "stdout", data: "/home/user/rakazo-home\n" };
        yield { type: "exit", code: 0 };
        return;
      }
      if (arg === "CHECK_MOUNTED") {
        if (options.failProbe) throw new Error("probe timed out");
        yield { type: "exit", code: isMounted ? 0 : 1 };
        return;
      }
      if (script.includes('find "$workspace" -mindepth 1')) {
        yield { type: "exit", code: options.hasLocalFiles ? 0 : 1 };
        return;
      }
      if (arg === "PREFLIGHT_CHECK") {
        if (options.failPreflight) {
          yield { type: "stderr", data: "archil CLI missing\n" };
          yield { type: "exit", code: 1 };
          return;
        }
        yield { type: "exit", code: 0 };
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
        if (options.failUnmount) {
          yield { type: "stderr", data: "device is busy\n" };
          yield { type: "exit", code: 1 };
          return;
        }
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
    readStoppedFile,
    writeFile: vi.fn(),
    exportWorkspace,
    importWorkspace,
    snapshot: vi.fn(),
    stop,
    destroy,
    ...(options.sleeping !== undefined
      ? {
          isStopped: vi.fn(async () => options.sleeping === true),
          isRunning: vi.fn(async () => options.sleeping !== true),
        }
      : {}),
    ...(options.withPageBrowser ? { pageBrowser: vi.fn() } : {}),
    ...(options.withOwnsReference ? { ownsReference: vi.fn(() => false) } : {}),
  };

  return {
    inner,
    executed,
    importWorkspace,
    exportWorkspace,
    stop,
    destroy,
    readStoppedFile,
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
  it("forwards browser routing when the underlying sandbox supports it", async () => {
    const { home } = await setupStore();
    const { inner } = makeInnerSandbox({ kind: "boat" });
    expect(new RemoteDiskSandbox(inner, home).configureBrowserEgress).toBeUndefined();

    const configureBrowserEgress = vi.fn(async () => true);
    const wrapped = new RemoteDiskSandbox({ ...inner, configureBrowserEgress }, home);
    const computer = { id: "c1", botId: "home-1", kind: "boat", providerRef: "sbx-boat" };
    const route = {
      relay: "https://relay.example",
      ticket: "test-ticket",
      hosts: ["site.example"],
    };
    const context = ctx();

    expect(await wrapped.configureBrowserEgress?.(computer, route, context)).toBe(true);
    expect(configureBrowserEgress).toHaveBeenCalledWith(computer, route, context);
  });

  it("mounts on prepare, skips tar restore/checkpoint, and switches cleanly from Boat to Daytona", async () => {
    const { disk, records, home } = await setupStore();

    const boat = makeInnerSandbox({ kind: "boat", withPageBrowser: true });
    const boatWrapped = new RemoteDiskSandbox(boat.inner, home);
    expect(boatWrapped.pageBrowser).toBeDefined();
    // Boat has no ownsReference; wrapper must not invent one (so ConfiguredSandbox uses ownConnection).
    expect(boatWrapped.ownsReference).toBeUndefined();

    const boatRef: ComputerRef = {
      id: "c1",
      botId: "home-1",
      kind: "boat",
      providerRef: "sbx-boat",
      fresh: true,
    };
    await boatWrapped.prepare(boatRef, ctx());

    expect(boat.getMounted()).toBe(true);
    expect(disk.issued).toHaveLength(1);
    const boatToken = disk.issued[0]!.tokenId;
    const mountCall = boat.executed.find((req) => req.argv[5]?.startsWith("MOUNT_DISK="));
    expect(mountCall?.env).toEqual({ ARCHIL_MOUNT_TOKEN: `secret-${boatToken}` });
    expect(mountCall?.outsideWorkspace).toBe(true);
    expect(mountCall?.argv[6]).toBe("/home/user/rakazo-home");

    // Reconnect while mounted and token tracked skips remounting.
    await boatWrapped.prepare(boatRef, ctx());
    expect(disk.issued).toHaveLength(1);

    await restoreComputerWorkspace(home, boatWrapped, "home-1", boatRef, ctx());
    expect(boat.importWorkspace).not.toHaveBeenCalled();

    const rev = await checkpointComputerWorkspace(home, boatWrapped, "home-1", boatRef, ctx());
    expect(rev).toMatch(/^rev-/);
    expect(boat.exportWorkspace).not.toHaveBeenCalled();

    await boatWrapped.stop(boatRef, ctx());
    expect(boat.getMounted()).toBe(false);
    expect(boat.stop).toHaveBeenCalledTimes(1);
    const unmountCall = boat.executed.find((req) => req.argv[5] === "UNMOUNT_DISK");
    expect(unmountCall?.outsideWorkspace).toBe(true);
    expect(unmountCall?.argv[6]).toBe("/home/user/rakazo-home");
    expect(disk.revoked).toContainEqual({ diskId: "dsk-1", tokenId: boatToken });
    expect(records.rows.get("home-1")?.mountTokenId).toBeNull();

    // Switch immediately to Daytona: mounts the exact same diskId with zero tar import.
    const daytona = makeInnerSandbox({ kind: "daytona", withPageBrowser: false });
    const daytonaWrapped = new RemoteDiskSandbox(daytona.inner, home);
    expect(daytonaWrapped.pageBrowser).toBeUndefined();

    const daytonaRef: ComputerRef = {
      id: "c1",
      botId: "home-1",
      kind: "daytona",
      providerRef: "sbx-daytona",
      fresh: true,
    };
    await daytonaWrapped.prepare(daytonaRef, ctx());
    expect(daytona.getMounted()).toBe(true);
    expect(disk.issued).toHaveLength(2);
    expect(disk.issued[1]!.diskId).toBe("dsk-1");

    await restoreComputerWorkspace(home, daytonaWrapped, "home-1", daytonaRef, ctx());
    expect(daytona.importWorkspace).not.toHaveBeenCalled();
  });

  it("falls back cleanly when preflight lacks CLI or /dev/fuse, and revokes tokens if mount fails", async () => {
    const { disk, records, home } = await setupStore();
    const missingCli = makeInnerSandbox({ kind: "e2b", failPreflight: true });
    const wrappedMissing = new RemoteDiskSandbox(missingCli.inner, home);
    const ref: ComputerRef = { id: "c1", botId: "home-1", kind: "e2b", providerRef: "sbx-e2b" };

    // Missing CLI falls back to object-API tar restore/checkpoint without minting any token.
    await wrappedMissing.prepare(ref, ctx());
    expect(disk.issued).toHaveLength(0);
    expect(await wrappedMissing.hasMountedHome(ref, ctx())).toBe(false);

    // Resuming a non-fresh VM that already has an attached remote disk must fail closed if
    // preflight fails, rather than booting into an empty underlying directory.
    await home.ensureDisk("home-resumed", ctx());
    await expect(
      wrappedMissing.prepare(
        { id: "c-resumed", botId: "home-resumed", kind: "e2b", providerRef: "sbx-e2b-2" },
        ctx(),
      ),
    ).rejects.toThrow("archil CLI missing");

    const e2b = makeInnerSandbox({ kind: "e2b", failMount: true });
    const wrapped = new RemoteDiskSandbox(e2b.inner, home);
    await expect(wrapped.prepare(ref, ctx())).rejects.toThrow("fuse missing");
    expect(disk.issued).toHaveLength(1);
    expect(disk.revoked).toEqual([
      { diskId: disk.issued[0]!.diskId, tokenId: disk.issued[0]!.tokenId },
    ]);
    expect(records.rows.get("home-1")?.mountTokenId).toBeNull();
    // Because mount failed, hasMountedHome must return false so checkpoints never drop local files.
    expect(await wrapped.hasMountedHome(ref, ctx())).toBe(false);
  });

  it("remounts if provider refuses stop, skips unmount on sleeping or unmounted VMs, and preserves replacement tokens", async () => {
    const { disk, records, home } = await setupStore();
    const boat = makeInnerSandbox({ kind: "boat", failStop: true });
    const wrapped = new RemoteDiskSandbox(boat.inner, home);
    const ref: ComputerRef = {
      id: "c1",
      botId: "home-1",
      kind: "boat",
      providerRef: "sbx-1",
      fresh: true,
    };

    await wrapped.prepare(ref, ctx());
    await expect(wrapped.stop(ref, ctx())).rejects.toThrow("provider refused stop");
    // Workspace was remounted so the still-running VM keeps writing to the remote disk.
    expect(boat.getMounted()).toBe(true);
    expect(disk.issued).toHaveLength(2);

    // A late stop revokes only the token observed before teardown, never a newer replacement token.
    const oldToken = records.rows.get("home-1")!.mountTokenId!;
    const racing = makeInnerSandbox({
      kind: "boat",
      mounted: true,
      onStop: () => {
        records.rows.get("home-1")!.mountTokenId = "tok-replacement";
      },
    });
    const wrappedRacing = new RemoteDiskSandbox(racing.inner, home);
    await wrappedRacing.stop(ref, ctx());
    expect(disk.revoked).toContainEqual({ diskId: "dsk-1", tokenId: oldToken });
    expect(disk.revoked).not.toContainEqual({ diskId: "dsk-1", tokenId: "tok-replacement" });
    expect(records.rows.get("home-1")?.mountTokenId).toBe("tok-replacement");

    // Stopping an already-sleeping VM never executes unmount commands inside the guest.
    const sleeping = makeInnerSandbox({ kind: "boat", sleeping: true });
    const wrappedSleeping = new RemoteDiskSandbox(sleeping.inner, home);
    await wrappedSleeping.stop(ref, ctx());
    expect(sleeping.executed).toHaveLength(0);
    expect(sleeping.stop).toHaveBeenCalledTimes(1);
    expect(records.rows.get("home-1")?.mountTokenId).toBe("tok-replacement");
    expect(disk.revoked).not.toContainEqual({ diskId: "dsk-1", tokenId: "tok-replacement" });
    const awake = makeInnerSandbox({ kind: "boat", mounted: true });
    await new RemoteDiskSandbox(awake.inner, home).stop(ref, ctx());
    expect(awake.getMounted()).toBe(false);
    expect(disk.revoked).toContainEqual({ diskId: "dsk-1", tokenId: "tok-replacement" });
  });

  it.each(["CHECK_MOUNTED", "UNMOUNT_DISK"])(
    "keeps the mount if a guest pauses during %s",
    async (command) => {
      const { disk, records, home } = await setupStore();
      const guest = makeInnerSandbox({ kind: "boat", sleeping: false });
      const sandbox = new RemoteDiskSandbox(guest.inner, home);
      const ref: ComputerRef = {
        id: "c1",
        botId: "home-1",
        kind: "boat",
        providerRef: "sbx-1",
        fresh: true,
      };
      await sandbox.prepare(ref, ctx());
      const tokenId = records.rows.get("home-1")!.mountTokenId;
      const execute = guest.inner.execute.bind(guest.inner);
      guest.inner.execute = async function* (computer, request, context) {
        if (request.argv[5] === command) throw new SandboxPausedError("paused");
        yield* execute(computer, request, context);
      };
      await expect(sandbox.stop(ref, ctx())).resolves.toBe("paused");
      expect(guest.stop).toHaveBeenCalledOnce();
      expect(records.rows.get("home-1")?.mountTokenId).toBe(tokenId);
      expect(disk.revoked).not.toContainEqual({ diskId: "dsk-1", tokenId });
    },
  );

  it("revokes the retained mount when a repeated stop finds the guest deleted", async () => {
    const { disk, records, home } = await setupStore();
    const guest = makeInnerSandbox({ kind: "boat", sleeping: true });
    const sandbox = new RemoteDiskSandbox(guest.inner, home);
    const ref: ComputerRef = {
      id: "c1",
      botId: "home-1",
      kind: "boat",
      providerRef: "sbx-1",
      fresh: true,
    };
    await sandbox.prepare(ref, ctx());
    const tokenId = records.rows.get("home-1")!.mountTokenId;
    const gone = Object.assign(new Error("deleted"), { name: "SandboxNotFoundError" });
    vi.mocked(guest.inner.isStopped!).mockRejectedValueOnce(gone);
    await expect(sandbox.stop(ref, ctx())).rejects.toBe(gone);
    expect(disk.revoked).toContainEqual({ diskId: "dsk-1", tokenId });
    expect(records.rows.get("home-1")?.mountTokenId).toBeNull();
  });

  it("propagates unmount failures on destroy and probe timeouts on hasMountedHome", async () => {
    const { home } = await setupStore();
    const busy = makeInnerSandbox({ kind: "boat", failUnmount: true });
    const wrappedBusy = new RemoteDiskSandbox(busy.inner, home);
    const ref: ComputerRef = {
      id: "c1",
      botId: "home-1",
      kind: "boat",
      providerRef: "sbx-busy",
      fresh: true,
    };

    await wrappedBusy.prepare(ref, ctx());
    await expect(wrappedBusy.destroy(ref, ctx())).rejects.toThrow("device is busy");
    expect(busy.destroy).not.toHaveBeenCalled();

    // Failing to detach a stale mount without a tracked token aborts prepare instead of recording
    // a fresh token over the stale mount.
    const staleBusy = makeInnerSandbox({ kind: "boat", mounted: true, failUnmount: true });
    const wrappedStaleBusy = new RemoteDiskSandbox(staleBusy.inner, home);
    const staleRef: ComputerRef = {
      id: "c2",
      botId: "home-stale",
      kind: "boat",
      providerRef: "sbx-stale",
    };
    await expect(wrappedStaleBusy.prepare(staleRef, ctx())).rejects.toThrow("device is busy");
    expect(await home.loadDisk("home-stale")).toBeUndefined();

    // Forced destroy (recovery/deletion) still destroys a wedged VM and revokes its token.
    const wedged = makeInnerSandbox({ kind: "boat", mounted: true, failProbe: true });
    const wrappedWedged = new RemoteDiskSandbox(wedged.inner, home);
    await wrappedWedged.destroy(ref, ctx(), { discardUnsaved: true });
    expect(wedged.destroy).toHaveBeenCalledTimes(1);

    // A slow or failing mount probe must throw rather than reporting a mounted home as unmounted.
    const slow = makeInnerSandbox({ kind: "boat", mounted: true, failProbe: true });
    const wrappedSlow = new RemoteDiskSandbox(slow.inner, home);
    await wrappedSlow.prepare({ ...ref, fresh: true }, ctx()).catch(() => undefined);
    await home.issueMount("home-1", "dsk-1", "slow", ctx());
    await expect(wrappedSlow.hasMountedHome(ref, ctx())).rejects.toThrow("probe timed out");
  });

  it("does not shadow live local files before or after a checkpoint attaches a disk, even on refused stop", async () => {
    const { disk, home } = await setupStore();
    const boat = makeInnerSandbox({ kind: "boat", hasLocalFiles: true, failStop: true });
    const wrapped = new RemoteDiskSandbox(boat.inner, home);
    const ref: ComputerRef = { id: "c1", botId: "home-1", kind: "boat", providerRef: "sbx-live" };

    await wrapped.prepare(ref, ctx());
    expect(boat.getMounted()).toBe(false);
    expect(disk.issued).toHaveLength(0);

    // Even after a checkpoint attaches a disk record without mounting, reconnect and refused stop
    // must keep leaving the local workspace untouched.
    await home.ensureDisk("home-1", ctx());
    await wrapped.prepare(ref, ctx());
    expect(boat.getMounted()).toBe(false);
    expect(disk.issued).toHaveLength(0);

    await expect(wrapped.stop(ref, ctx())).rejects.toThrow("provider refused stop");
    expect(boat.getMounted()).toBe(false);
    expect(disk.issued).toHaveLength(0);
    expect(await wrapped.hasMountedHome(ref, ctx())).toBe(false);
  });

  it("never falls back to stale provider snapshots when a file was deleted from the attached disk", async () => {
    const { disk, home } = await setupStore();
    await home.ensureDisk("home-1", ctx());
    disk.files.set("shared/report.txt", Buffer.from("stopped-ok"));

    const boat = makeInnerSandbox({
      kind: "boat",
      fallbackStoppedFile: Buffer.from("stale-deleted-copy"),
    });
    const wrapped = new RemoteDiskSandbox(boat.inner, home);
    const ref: ComputerRef = { id: "c1", botId: "home-1", kind: "boat", providerRef: "sbx-boat" };

    const present = await wrapped.readStoppedFile(ref, "shared/report.txt", ctx(), {
      maxBytes: 1024,
    });
    expect(Buffer.from(present!).toString("utf8")).toBe("stopped-ok");

    // Deleted file returns undefined without falling back to Boat's stale snapshot.
    const deleted = await wrapped.readStoppedFile(ref, "shared/deleted.txt", ctx(), {
      maxBytes: 1024,
    });
    expect(deleted).toBeUndefined();
    expect(boat.readStoppedFile).not.toHaveBeenCalled();
  });
});
