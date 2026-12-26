import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AdapterContext, SandboxProvider } from "@rakazo/adapter-kit";
import { SandboxDamagedError } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import type * as Db from "@rakazo/db";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopSandboxProvider } from "../providers/computer/desktop/desktop-sandbox.js";
import { FakeSandboxProvider } from "../providers/computer/fake/fake-sandbox.js";
import { InMemoryJobQueue } from "../runs/wakeups/wakeup.js";
import { LocalAgentHomeStore } from "../storage/home.js";
import type { AgentHomeRecords, StoredHome } from "../storage/home-object-store.js";
import { ObjectAgentHomeStore } from "../storage/home-object-store.js";
import { MemoryObjectStorage } from "../storage/object-storage.test-support.js";
import {
  ComputerBusyError,
  ComputerRecoveryRequiredError,
  provisionComputer,
  replaceComputer,
} from "./computer-lifecycle.js";

// The plan's size is read from billing, which these Prisma doubles do not model.
vi.mock("@rakazo/db", async (importOriginal) => ({
  ...(await importOriginal<typeof Db>()),
  planComputerSize: vi.fn(async () => "standard"),
  planComputerStart: vi.fn(async () => ({ size: "standard", trial: false })),
}));

const context = {
  operationId: "recovery",
  traceId: "recovery",
  spaceId: "space",
  userId: "user",
  botId: "bot",
  signal: new AbortController().signal,
} satisfies AdapterContext;
const rollbackContext = { ...context, signal: expect.objectContaining({ aborted: false }) };
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(provider: "fake" | "desktop" = "fake") {
  const root = await mkdtemp(path.join(tmpdir(), "rakazo-recovery-"));
  roots.push(root);
  const sandbox: SandboxProvider =
    provider === "desktop" ? new DesktopSandboxProvider({ root }) : new FakeSandboxProvider();
  const home = new LocalAgentHomeStore(path.join(root, "homes"));
  const first = await sandbox.provision({ botId: "bot", homePath: root }, context);
  await home.writeFile("bot", "notes.txt", "checkpoint", context);
  await sandbox.writeFile(
    first,
    { path: "notes.txt", content: new TextEncoder().encode("live work") },
    context,
  );
  const row = {
    id: "computer",
    homeKey: "bot",
    scope: "dedicated",
    state: "running",
    providerRef: first.providerRef as string | null,
    kind: first.kind,
    controlHolder: "none",
    controlLeaseId: null,
    maintenanceId: null as string | null,
    homeRevision: "saved",
    updatedAt: new Date("2024-01-01T00:00:00.000Z"),
  };
  // Model the atomic scalar predicates used by claims, including stale references
  // and the updatedAt claim stamp used for booting reclaim / end-of-boot writes.
  const computer = {
    findUnique: vi.fn(async () => ({ ...row })),
    findUniqueOrThrow: vi.fn(async () => ({ ...row })),
    findFirst: vi.fn(async () => ({
      state: "running",
      restorePending: false,
      screenGeneration: 0,
    })),
    updateMany: vi.fn(async ({ where, data }) => {
      const matches = ["id", "state", "providerRef", "kind", "updatedAt"].every(
        (key) => !(key in where) || where[key] === row[key as keyof typeof row],
      );
      if (!matches) return { count: 0 };
      Object.assign(row, { updatedAt: new Date(row.updatedAt.getTime() + 1) }, data);
      return { count: 1 };
    }),
    update: vi.fn(async ({ data }) =>
      Object.assign(row, { updatedAt: new Date(row.updatedAt.getTime() + 1) }, data),
    ),
  };
  const prisma = {
    computer,
    computerExecutionLease: { findFirst: vi.fn().mockResolvedValue(null) },
    run: { findFirst: vi.fn().mockResolvedValue(null) },
    $queryRaw: vi.fn(async () => []),
    space: { findUnique: vi.fn(async () => null) },
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
  };
  const deps = {
    prisma: prisma as unknown as PrismaClient,
    sandbox,
    home,
    jobs: new InMemoryJobQueue(),
    events: {
      draftRecordingsOfLease: vi.fn(async () => []),
    } as unknown as ThreadEvents,
    dataDir: root,
  };
  return { deps, row, computer, first, root };
}

/** Control fields parked on a suspending row that an interrupted teardown never ended. */
function parkedControl() {
  return {
    controlHolder: "none",
    controlLeaseId: "parked-lease",
    controlLeaseExpiresAt: new Date(0),
    controlBotId: "bot",
    controlUserId: "user",
  };
}

const releasedControl = {
  controlHolder: "none",
  controlLeaseId: null,
  controlLeaseExpiresAt: null,
  controlBotId: null,
  controlUserId: null,
};

/** A fresh computer row whose stale suspend claim left control parked. */
async function parkedSuspending() {
  const harness = await fixture();
  Object.assign(harness.row, { state: "suspending", ...parkedControl() });
  return harness;
}

async function failedParkedReset() {
  const harness = await parkedSuspending();
  const { deps, row, first } = harness;
  const failure = new Error("sandbox destroy failed: 500");
  const destroy = vi.spyOn(deps.sandbox, "destroy").mockRejectedValueOnce(failure);

  await expect(replaceComputer(deps, row.id, "reset", context)).rejects.toBe(failure);
  expect(row).toMatchObject({ state: "error", ...parkedControl() });

  // A guest that could not be destroyed is unreachable until provision reconnects it.
  const sandbox = deps.sandbox as FakeSandboxProvider;
  sandbox.boxes.get(first.id)!.running = false;
  const control = sandbox.setScreenControl.bind(sandbox);
  const revoke = vi
    .spyOn(sandbox, "setScreenControl")
    .mockImplementation(async (computer, interactive, ctx, leaseId) => {
      if (!sandbox.boxes.get(computer.id)?.running) throw new Error("guest unreachable");
      expect(row.state).toBe("booting");
      await control(computer, interactive, ctx, leaseId);
    });

  return { ...harness, destroy, revoke };
}

/**
 * An object-backed home store over an in-memory bucket; `revision` is the home's stored one.
 * `otherHost` is another API or worker host with the same bucket and database.
 */
function objectHome(root: string, revision: string | null = null) {
  const stored: StoredHome = {
    storageId: "home",
    restoreId: null,
    revision,
    key: { id: "key", spaceId: "space", version: 1, key: randomBytes(32) },
  };
  const storage = new MemoryObjectStorage();
  const records: AgentHomeRecords = {
    load: async () => stored,
    create: async () => stored,
    advance: async (_homeKey, _storageId, from, to, publication) => {
      if (stored.revision !== from) return false;
      await publication?.writeProposal();
      if (!publication?.recoveryOf) stored.revision = to;
      return true;
    },
    prune: async () => [],
    versions: async () => undefined,
    restore: async () => undefined,
    revisions: async () => new Map(),
    withCacheLock: (key, work) =>
      work(
        () => records.cacheState(key),
        async () => false,
      ),
    cacheState: async () => ({
      id: "computer",
      spaceId: "space",
      userId: "user",
      providerRef: null,
      updatedAt: new Date(0),
      kind: "desktop",
      state: "stopped",
      storageId: stored.storageId,
      storedRevision: stored.revision,
      restoreId: stored.restoreId,
    }),
  };
  const host = (dir: string) => new ObjectAgentHomeStore(path.join(root, dir), storage, records);
  return Object.assign(host("object-homes"), { otherHost: () => host("other-host") });
}

/**
 * A computer that boots or reconnects on Docker, its home in object storage shared with another
 * host, and the files its cached home held when provision mounted it.
 */
async function dockerBoot({
  stopped = false,
  kind = "docker",
}: {
  stopped?: boolean;
  kind?: "docker" | "desktop";
} = {}) {
  const { deps, row, root } = await fixture();
  row.kind = kind;
  if (stopped) Object.assign(row, { state: "stopped", providerRef: null });
  deps.sandbox.provisionKind = async () => "docker";
  vi.spyOn(deps.sandbox, "isRunning").mockResolvedValue(false);
  const boot = deps.sandbox.provision.bind(deps.sandbox);
  let booted: string[] | undefined;
  vi.spyOn(deps.sandbox, "provision").mockImplementation(async (request, ctx) => {
    booted = (await readdir(request.homePath).catch(() => [])).sort();
    return { ...(await boot(request, ctx)), kind: "docker" };
  });
  const home = objectHome(root);
  const otherHost = home.otherHost();
  const save = async (store: ObjectAgentHomeStore, name: string) => {
    const src = await mkdtemp(path.join(root, "staged-"));
    await writeFile(path.join(src, name), name);
    await store.commit("bot", src, context);
  };
  const start = async () => {
    await provisionComputer({ ...deps, home }, row.id, context);
    return booted;
  };
  return { home, otherHost, save, start };
}

describe("computer recovery preserves live work", () => {
  it("keeps a quarantined computer isolated and reports that recovery is required", async () => {
    const { deps, row, computer } = await fixture();
    row.state = "quarantined";
    const provision = vi.spyOn(deps.sandbox, "provision");
    const before = { ...row };

    await expect(provisionComputer(deps, row.id, context)).rejects.toBeInstanceOf(
      ComputerRecoveryRequiredError,
    );
    expect(row).toEqual(before);
    expect(provision).not.toHaveBeenCalled();
    expect(computer.update).not.toHaveBeenCalled();
    expect(computer.updateMany).not.toHaveBeenCalled();
  });

  it("brings an object-stored home into the local cache before a Docker computer boots on it", async () => {
    const { deps, row, root } = await fixture();
    row.state = "stopped";
    row.providerRef = null;
    // Host access was turned off, so a computer that last ran on this Mac now boots in Docker.
    row.kind = "desktop";
    deps.sandbox.provisionKind = async () => "docker";
    const home = objectHome(root);
    const hydrate = vi.spyOn(home, "hydrate");
    const provision = vi.spyOn(deps.sandbox, "provision");

    await provisionComputer({ ...deps, home }, row.id, context);

    expect(hydrate).toHaveBeenCalledWith("bot", { mount: "fresh" });
    expect(hydrate.mock.invocationCallOrder[0]).toBeLessThan(
      provision.mock.invocationCallOrder[0]!,
    );
  });

  it("downloads the home before boot when the provider's own kind mounts it, whatever the row last ran on", async () => {
    const { deps, row, root } = await fixture();
    row.state = "stopped";
    row.providerRef = null;
    row.kind = "e2b";
    const own = deps.sandbox.describe();
    vi.spyOn(deps.sandbox, "describe").mockReturnValue({ ...own, id: "docker" });
    const home = objectHome(root);
    const hydrate = vi.spyOn(home, "hydrate");
    const provision = vi.spyOn(deps.sandbox, "provision");

    await provisionComputer({ ...deps, home }, row.id, context);

    expect(hydrate).toHaveBeenCalledWith("bot", { mount: "fresh" });
    expect(hydrate.mock.invocationCallOrder[0]).toBeLessThan(
      provision.mock.invocationCallOrder[0]!,
    );
  });

  it("fails a start that mounts a home it chose not to download, and downloads on the next", async () => {
    const { deps, row, root, first } = await fixture();
    await deps.sandbox.destroy(first, context);
    row.state = "stopped";
    row.providerRef = null;
    // Host access is turned off between choosing the kind and provisioning.
    deps.sandbox.provisionKind = async () => "desktop";
    const provisionFake = deps.sandbox.provision.bind(deps.sandbox);
    let mounted: string[] | undefined;
    vi.spyOn(deps.sandbox, "provision").mockImplementation(async (request, ctx) => {
      // Like the Docker supervisor, which creates a missing home folder to mount it.
      await mkdir(request.homePath, { recursive: true });
      mounted = await readdir(request.homePath);
      return { ...(await provisionFake(request, ctx)), kind: "docker" };
    });
    const destroy = vi.spyOn(deps.sandbox, "destroy");
    const home = objectHome(root);
    await home.writeFile("bot", "notes.txt", "saved", context);
    await rm(home.pathFor("bot"), { recursive: true });
    const hydrate = vi.spyOn(home, "hydrate");

    await expect(provisionComputer({ ...deps, home }, row.id, context)).rejects.toThrow(
      "Computer host changed while it was starting",
    );
    expect(hydrate).not.toHaveBeenCalled();
    expect(destroy).toHaveBeenCalledOnce();
    expect(row.state).toBe("error");

    deps.sandbox.provisionKind = async () => "docker";
    await provisionComputer({ ...deps, home }, row.id, context);
    expect(hydrate).toHaveBeenCalledOnce();
    expect(mounted).toEqual(["notes.txt"]);
    expect(row).toMatchObject({ state: "running", kind: "docker" });
  });

  it("forgets a missing cache only once its start holds the claim", async () => {
    const { deps, row, root, computer } = await fixture();
    row.state = "stopped";
    row.providerRef = null;
    const home = objectHome(root);
    // Another process on the same data directory may be restoring this home for the start
    // that claimed it, so a start that lost the claim must not touch the cache.
    const forget = vi.spyOn(home, "forgetMissingCache");
    computer.updateMany.mockResolvedValueOnce({ count: 0 });

    await expect(provisionComputer({ ...deps, home }, row.id, context)).rejects.toBeInstanceOf(
      ComputerBusyError,
    );
    expect(forget).not.toHaveBeenCalled();
  });

  it("downloads when a Docker computer reconnects after a failed reconnect recreated its deleted cache", async () => {
    const { deps, row, root } = await fixture();
    row.kind = "docker";
    vi.spyOn(deps.sandbox, "isRunning").mockResolvedValue(false);
    // Host access is on for the first reconnect, which fails after the folder is created.
    deps.sandbox.provisionKind = async () => "desktop";
    const provisionFake = deps.sandbox.provision.bind(deps.sandbox);
    let mounted: string[] | undefined;
    vi.spyOn(deps.sandbox, "provision")
      .mockRejectedValueOnce(new Error("Local computer unavailable"))
      .mockImplementation(async (request, ctx) => {
        mounted = await readdir(request.homePath);
        return { ...(await provisionFake(request, ctx)), kind: "docker" };
      });
    const home = objectHome(root);
    await home.writeFile("bot", "notes.txt", "saved", context);
    await rm(home.pathFor("bot"), { recursive: true });

    await expect(provisionComputer({ ...deps, home }, row.id, context)).rejects.toThrow(
      "Local computer unavailable",
    );
    expect(row).toMatchObject({ state: "running", kind: "docker" });
    deps.sandbox.provisionKind = async () => "docker";
    await provisionComputer({ ...deps, home }, row.id, context);
    expect(mounted).toEqual(["notes.txt"]);
  });

  it("stops a resumed computer that mounts a home it chose not to download", async () => {
    const { deps, row, root, first } = await fixture();
    row.state = "suspended";
    deps.sandbox.provisionKind = async () => "desktop";
    const provisionFake = deps.sandbox.provision.bind(deps.sandbox);
    vi.spyOn(deps.sandbox, "provision").mockImplementation(async (request, ctx) => ({
      ...(await provisionFake(request, ctx)),
      kind: "docker",
    }));
    const stop = vi.spyOn(deps.sandbox, "stop");
    const destroy = vi.spyOn(deps.sandbox, "destroy");

    await expect(
      provisionComputer({ ...deps, home: objectHome(root) }, row.id, context),
    ).rejects.toThrow("Computer host changed while it was starting");
    expect(stop).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: "docker", fresh: false }),
      rollbackContext,
      { keepUnsaved: true },
    );
    expect(destroy).not.toHaveBeenCalled();
    expect(row).toMatchObject({ state: "error", providerRef: first.providerRef });
  });

  it("fails a start whose automatic recovery mounts a home it chose not to download", async () => {
    const { deps, row, root } = await fixture();
    row.state = "suspended";
    // Host access is turned off while the damaged computer is stopped and started again.
    deps.sandbox.provisionKind = async () => "desktop";
    const provisionFake = deps.sandbox.provision.bind(deps.sandbox);
    const provision = vi
      .spyOn(deps.sandbox, "provision")
      .mockImplementationOnce(provisionFake)
      .mockImplementationOnce(async (request, ctx) => ({
        ...(await provisionFake(request, ctx)),
        kind: "docker",
      }));
    vi.spyOn(deps.sandbox, "prepare").mockRejectedValueOnce(new SandboxDamagedError());
    const stop = vi.spyOn(deps.sandbox, "stop");
    const home = objectHome(root);
    const hydrate = vi.spyOn(home, "hydrate");

    await expect(provisionComputer({ ...deps, home }, row.id, context)).rejects.toThrow(
      "Computer host changed while it was starting",
    );
    expect(provision).toHaveBeenCalledTimes(2);
    expect(hydrate).not.toHaveBeenCalled();
    expect(stop).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "docker" }),
      rollbackContext,
      { keepUnsaved: true },
    );
    expect(row.state).toBe("error");
  });

  it("resumes a suspended computer without downloading its stored home", async () => {
    const { deps, row, root, first } = await fixture();
    row.state = "suspended";
    // The stored object cannot be read; resuming the provider's own disk does not need it.
    const home = objectHome(root, "unreadable");
    const hydrate = vi.spyOn(home, "hydrate");
    const provision = vi.spyOn(deps.sandbox, "provision");

    const resumed = await provisionComputer({ ...deps, home }, row.id, context);

    expect(provision).toHaveBeenCalledOnce();
    expect(hydrate).not.toHaveBeenCalled();
    expect(row).toMatchObject({ state: "running", providerRef: first.providerRef });
    expect(
      new TextDecoder().decode(await deps.sandbox.readFile(resumed, "notes.txt", context)),
    ).toBe("live work");
  });

  it("downloads the stored home only when a replacement restores it", async () => {
    const { deps, row, root, first } = await fixture();
    await deps.sandbox.destroy(first, context);
    row.state = "suspended";
    const home = objectHome(root);
    await home.writeFile("bot", "notes.txt", "saved", context);
    await home.evictCache("bot");
    const hydrate = vi.spyOn(home, "hydrate");
    const provision = vi.spyOn(deps.sandbox, "provision");

    const replaced = await provisionComputer({ ...deps, home }, row.id, context);

    expect(replaced.fresh).toBe(true);
    expect(hydrate).toHaveBeenCalledOnce();
    expect(hydrate.mock.invocationCallOrder[0]).toBeGreaterThan(
      provision.mock.invocationCallOrder[0]!,
    );
    expect(
      new TextDecoder().decode(await deps.sandbox.readFile(replaced, "notes.txt", context)),
    ).toBe("saved");
  });

  it("restores the saved home when a computer that does not mount it starts after its cache was deleted", async () => {
    const { deps, row, root, first } = await fixture();
    await deps.sandbox.destroy(first, context);
    row.state = "stopped";
    row.providerRef = null;
    const home = objectHome(root);
    await home.writeFile("bot", "notes.txt", "saved", context);
    await rm(home.pathFor("bot"), { recursive: true });

    const replaced = await provisionComputer({ ...deps, home }, row.id, context);

    expect(
      new TextDecoder().decode(await deps.sandbox.readFile(replaced, "notes.txt", context)),
    ).toBe("saved");
  });

  it.each([
    ["starts", true],
    ["reconnects", false],
  ])(
    "downloads the saved home when a Docker computer %s after its cache was deleted",
    async (_, stopped) => {
      const { home, save, start } = await dockerBoot({ stopped });
      await save(home, "saved.txt");
      await home.hydrate("bot");
      await rm(home.pathFor("bot"), { recursive: true });

      expect(await start()).toEqual(["saved.txt"]);
    },
  );

  it("downloads the saved home when a desktop computer reconnects on Docker", async () => {
    const { home, otherHost, save, start } = await dockerBoot({ kind: "desktop" });
    await save(home, "saved.txt");
    await home.hydrate("bot");
    await save(otherHost, "elsewhere.txt");

    expect(await start()).toEqual(["elsewhere.txt"]);
  });

  it("downloads a newer saved home over the cache when a stopped Docker computer starts", async () => {
    const { home, otherHost, save, start } = await dockerBoot({ stopped: true });
    await save(home, "saved.txt");
    await home.hydrate("bot");
    await writeFile(path.join(home.pathFor("bot"), "live.txt"), "left behind");
    await save(otherHost, "elsewhere.txt");

    expect(await start()).toEqual(["elsewhere.txt"]);
  });

  it.each([
    ["downloaded", false],
    ["saved by the computer", true],
  ])("keeps the live cache of a Docker computer reconnecting to itself, %s", async (_, saved) => {
    const { home, otherHost, save, start } = await dockerBoot();
    await save(home, "saved.txt");
    await home.hydrate("bot");
    // A save keeps its proposal as the cache's revision.
    if (saved) await home.revise("bot");
    await writeFile(path.join(home.pathFor("bot"), "live.txt"), "unsaved work");
    await save(otherHost, "elsewhere.txt");

    expect(await start()).toEqual(["live.txt", "saved.txt"]);
  });

  it("blocks competing maintenance and boots while an update owns the computer", async () => {
    const { deps, row } = await fixture();
    row.maintenanceId = "other-update";
    const destroy = vi.spyOn(deps.sandbox, "destroy");
    const provision = vi.spyOn(deps.sandbox, "provision");
    await expect(provisionComputer(deps, row.id, context)).rejects.toBeInstanceOf(
      ComputerBusyError,
    );
    for (const mode of ["update", "recover", "reset"] as const) {
      await expect(replaceComputer(deps, row.id, mode, context)).rejects.toBeInstanceOf(
        ComputerBusyError,
      );
    }
    expect(destroy).not.toHaveBeenCalled();
    expect(provision).not.toHaveBeenCalled();
  });

  it("claims a running computer before concurrent workers can create competing replacements", async () => {
    const { deps, row, computer, first } = await fixture();
    await deps.sandbox.destroy(first, context);
    row.providerRef = "missing-provider";
    // Both workers read the original row before either claims it; later reads
    // (claim stamp, activation) must see the live row so updatedAt fencing works.
    const original = { ...row };
    let reads = 0;
    computer.findUniqueOrThrow.mockImplementation(async () => {
      reads += 1;
      if (reads <= 2) return { ...original };
      return { ...row };
    });
    const provision = vi.spyOn(deps.sandbox, "provision");
    const restore = vi.spyOn(deps.sandbox, "importWorkspace");
    const results = await Promise.allSettled([
      provisionComputer(deps, row.id, context),
      provisionComputer(deps, row.id, { ...context, botId: "other-bot" }),
    ]);
    const successful = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    expect(successful).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(ComputerBusyError);
    expect(provision).toHaveBeenCalledOnce();
    expect(restore).toHaveBeenCalledOnce();
    expect(row.providerRef).toBe(successful[0]?.value.providerRef);
    expect(row.state).toBe("running");
  });

  it("rejects a delayed reconnect whose original reference was already replaced", async () => {
    const { deps, row, computer, first } = await fixture();
    await deps.sandbox.destroy(first, context);
    row.providerRef = "missing-provider";
    const stale = { ...row };
    const winner = await provisionComputer(deps, row.id, context);
    await deps.sandbox.writeFile(
      winner,
      { path: "notes.txt", content: new TextEncoder().encode("winner work") },
      context,
    );
    computer.findUniqueOrThrow.mockResolvedValue(stale);
    const provision = vi.spyOn(deps.sandbox, "provision");
    await expect(provisionComputer(deps, row.id, context)).rejects.toBeInstanceOf(
      ComputerBusyError,
    );
    expect(provision).not.toHaveBeenCalled();
    expect(row.providerRef).toBe(winner.providerRef);
    expect(
      new TextDecoder().decode(await deps.sandbox.readFile(winner, "notes.txt", context)),
    ).toBe("winner work");
  });

  it("claims an abandoned booting computer only once when callers have no screenLeaseId", async () => {
    const { deps, row, computer } = await fixture();
    row.state = "booting";
    row.providerRef = null;
    const observed = { ...row };
    let reads = 0;
    computer.findUniqueOrThrow.mockImplementation(async () => {
      reads += 1;
      // First two reads are the concurrent observations before either claims.
      if (reads <= 2) return { ...observed };
      return { ...row };
    });
    const provision = vi.spyOn(deps.sandbox, "provision");
    const setTimeoutReal = globalThis.setTimeout;
    vi.stubGlobal("setTimeout", ((fn: (...args: never[]) => void, _ms?: number, ...args: never[]) =>
      setTimeoutReal(fn, 0, ...args)) as unknown as typeof setTimeout);
    try {
      const results = await Promise.allSettled([
        provisionComputer(deps, row.id, context),
        provisionComputer(deps, row.id, { ...context, botId: "other-bot" }),
      ]);
      const successful = results.filter((result) => result.status === "fulfilled");
      const rejected = results.filter((result) => result.status === "rejected");
      expect(successful).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]?.reason).toBeInstanceOf(ComputerBusyError);
      expect(provision).toHaveBeenCalledOnce();
      expect(row.state).toBe("running");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    // Its new machines get new references, so this one is the original disk with newer files.
    { kind: "local-vm", files: "live work" },
    { kind: "local-vm", files: "live work", fails: "setup" },
    // A new pod takes the old one's name, so this one can be an empty replacement.
    { kind: "kubernetes", files: "checkpoint" },
    { kind: "kubernetes", files: "checkpoint", fails: "provider" },
    // Its last save was refused, so its disk is the only copy of the newer files.
    { kind: "kubernetes", files: "live work", fails: "provider", refused: true },
  ])(
    "starts $kind with $files after a killed start (then fails: $fails, refused save: $refused)",
    async (test) => {
      const { deps, row, first } = await fixture();
      const sandbox = deps.sandbox as FakeSandboxProvider;
      const provision = sandbox.provision.bind(sandbox);
      Object.assign(row, {
        kind: test.kind,
        homeBackupPendingAt: test.refused ? new Date() : null,
      });
      const provisions = vi.spyOn(sandbox, "provision").mockImplementation(async (...args) => ({
        ...(await provision(...args)),
        kind: test.kind,
      }));
      sandbox.boxes.get(first.id)!.running = false;
      const killed = deferred();
      const prepare = vi.spyOn(sandbox, "prepare").mockImplementationOnce(() => {
        killed.resolve();
        return new Promise(() => undefined);
      });
      void provisionComputer(deps, row.id, context);
      await killed.promise;
      expect(row).toMatchObject({ state: "booting", providerRef: first.providerRef });

      row.updatedAt = new Date(0);
      if (test.fails === "provider") {
        provisions.mockRejectedValueOnce(new Error("provider unavailable"));
      } else if (test.fails === "setup") {
        prepare.mockRejectedValueOnce(new Error("setup failed"));
        vi.spyOn(sandbox, "stop").mockRejectedValueOnce(new Error("stop failed"));
      }
      // Taking over first waits out the abandoned start.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const takeover = provisionComputer(deps, row.id, context).catch((error: Error) => error);
      await vi.advanceTimersByTimeAsync(10_000);
      vi.useRealTimers();
      if (test.fails) {
        expect(await takeover).toBeInstanceOf(Error);
        expect(row.state).toBe("error");
        await provisionComputer(deps, row.id, context);
      }
      await takeover;
      expect(row).toMatchObject({ state: "running", providerRef: first.providerRef });
      expect(new TextDecoder().decode(await sandbox.readFile(first, "notes.txt", context))).toBe(
        test.files,
      );
    },
  );

  it("preserves the reference and workspace through an uncertain reconnect and a retry", async () => {
    const { deps, row, first } = await fixture();
    const error = new Error("fetch failed");
    // The provider cannot confirm the computer runs, so each attempt reconnects.
    vi.spyOn(deps.sandbox as FakeSandboxProvider, "isRunning").mockResolvedValue(false);
    vi.spyOn(deps.sandbox, "provision").mockRejectedValueOnce(error);
    const restore = vi.spyOn(deps.sandbox, "importWorkspace");
    const destroy = vi.spyOn(deps.sandbox, "destroy");
    await expect(provisionComputer(deps, row.id, context)).rejects.toBe(error);
    expect(row).toMatchObject({ state: "running", providerRef: first.providerRef });
    const reconnected = await provisionComputer(deps, row.id, context);
    expect(reconnected).toMatchObject({ providerRef: first.providerRef, fresh: false });
    expect(restore).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
    expect(
      new TextDecoder().decode(await deps.sandbox.readFile(reconnected, "notes.txt", context)),
    ).toBe("live work");
  });

  it.each(["error", "stopped", "suspended"])(
    "reconnects desktop files after an adapter restart from %s without importing an old checkpoint",
    async (state) => {
      const { deps, row, root, first } = await fixture("desktop");
      row.state = state;
      deps.sandbox = new DesktopSandboxProvider({ root });
      const restore = vi.spyOn(deps.sandbox, "importWorkspace");
      const reconnected = await provisionComputer(deps, row.id, context);
      expect(reconnected).toMatchObject({ providerRef: first.providerRef, fresh: false });
      expect(restore).not.toHaveBeenCalled();
      expect(
        new TextDecoder().decode(await deps.sandbox.readFile(reconnected, "notes.txt", context)),
      ).toBe("live work");
    },
  );

  it("reuses a running desktop computer another process started without revoking its screens", async () => {
    const { deps, row, root, computer, first } = await fixture("desktop");
    deps.sandbox = new DesktopSandboxProvider({ root });
    const provision = vi.spyOn(deps.sandbox, "provision");

    const reused = await provisionComputer(deps, row.id, context);

    expect(provision).not.toHaveBeenCalled();
    expect(reused.providerRef).toBe(first.providerRef);
    expect(
      new TextDecoder().decode(await deps.sandbox.readFile(reused, "notes.txt", context)),
    ).toBe("live work");
    expect(computer.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ state: "booting" }) }),
    );
    expect(row.state).toBe("running");
  });

  it.each(["retained", "restarted"])(
    "restores the checkpoint when a desktop workspace is actually absent with a %s provider",
    async (provider) => {
      const { deps, row, root, first } = await fixture("desktop");
      expect(first.fresh).toBe(true);
      await rm(first.providerRef, { recursive: true });
      if (provider === "restarted") deps.sandbox = new DesktopSandboxProvider({ root });
      const reconnected = await provisionComputer(deps, row.id, context);
      expect(reconnected).toMatchObject({ providerRef: first.providerRef, fresh: true });
      expect(
        new TextDecoder().decode(await deps.sandbox.readFile(reconnected, "notes.txt", context)),
      ).toBe("checkpoint");
    },
  );

  it.each([
    "Path notes.txt not found",
    "404: file not found",
    "command not found",
    "checkpoint directory does not exist",
    "export process killed",
    "ECONNRESET",
  ])("aborts update and its retry when checkpoint fails with %s", async (message) => {
    const { deps, row, first } = await fixture();
    const error = new Error(message);
    vi.spyOn(deps.sandbox, "exportWorkspace").mockImplementation(async function* () {
      yield { path: "notes.txt", content: new TextEncoder().encode("incomplete checkpoint") };
      throw error;
    });
    const destroy = vi.spyOn(deps.sandbox, "destroy");
    const provision = vi.spyOn(deps.sandbox, "provision");
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(replaceComputer(deps, row.id, "update", context)).rejects.toBe(error);
      expect(row).toMatchObject({
        state: "running",
        providerRef: first.providerRef,
        homeRevision: "saved",
      });
    }
    expect(destroy).not.toHaveBeenCalled();
    expect(provision).not.toHaveBeenCalled();
    expect(new TextDecoder().decode(await deps.sandbox.readFile(first, "notes.txt", context))).toBe(
      "live work",
    );
    expect(await deps.home.readFile("bot", "notes.txt", context)).toBe("checkpoint");
  });

  it("continues update from the last revision when checkpoint finds the sandbox gone", async () => {
    const { deps, row } = await fixture();
    vi.spyOn(deps.sandbox, "exportWorkspace").mockImplementation(async function* () {
      yield { path: "notes.txt", content: new TextEncoder().encode("incomplete checkpoint") };
      throw Object.assign(new Error("Sandbox not found"), { name: "SandboxNotFoundError" });
    });
    const updated = await replaceComputer(deps, row.id, "update", context);
    expect(updated.fresh).toBe(true);
    expect(row).toMatchObject({ state: "running", providerRef: updated.providerRef });
    expect(
      new TextDecoder().decode(await deps.sandbox.readFile(updated, "notes.txt", context)),
    ).toBe("checkpoint");
    expect(await deps.home.readFile("bot", "notes.txt", context)).toBe("checkpoint");
  });

  it.each(["running", "error"])(
    "updates a %s computer only after saving its current workspace",
    async (state) => {
      const { deps, row } = await fixture();
      row.state = state;
      const updated = await replaceComputer(deps, row.id, "update", context);
      expect(updated.fresh).toBe(true);
      expect(row).toMatchObject({ state: "running", providerRef: updated.providerRef });
      expect(
        new TextDecoder().decode(await deps.sandbox.readFile(updated, "notes.txt", context)),
      ).toBe("live work");
      expect(await deps.home.readFile("bot", "notes.txt", context)).toBe("live work");
    },
  );

  it("resets a computer stuck suspending after a hung stop", async () => {
    const { deps, row } = await fixture();
    row.state = "suspending";
    const updated = await replaceComputer(deps, row.id, "reset", context);
    expect(updated.fresh).toBe(true);
    expect(row).toMatchObject({ state: "running", providerRef: updated.providerRef });
    expect(
      new TextDecoder().decode(await deps.sandbox.readFile(updated, "notes.txt", context)),
    ).toBe("checkpoint");
  });

  it("resets a computer a restart left suspending with a stale parked control", async () => {
    const { deps, row } = await parkedSuspending();
    const updated = await replaceComputer(deps, row.id, "reset", context);
    expect(updated.fresh).toBe(true);
    expect(row).toMatchObject({
      state: "running",
      providerRef: updated.providerRef,
      ...releasedControl,
    });
    expect(
      new TextDecoder().decode(await deps.sandbox.readFile(updated, "notes.txt", context)),
    ).toBe("checkpoint");
  });

  it("keeps the parked lease after a failed Reset destroy and retries Reset", async () => {
    const { deps, row, destroy, revoke } = await failedParkedReset();
    const updated = await replaceComputer(deps, row.id, "reset", context);
    expect(destroy).toHaveBeenCalledTimes(2);
    expect(revoke).not.toHaveBeenCalled();
    expect(updated.fresh).toBe(true);
    expect(row).toMatchObject({
      state: "running",
      providerRef: updated.providerRef,
      ...releasedControl,
    });
    expect(
      new TextDecoder().decode(await deps.sandbox.readFile(updated, "notes.txt", context)),
    ).toBe("checkpoint");
  });

  it("revokes the parked lease on a normal Start after a failed Reset destroy", async () => {
    const { deps, row, first, destroy, revoke } = await failedParkedReset();
    const started = await provisionComputer(deps, row.id, context);
    expect(revoke).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ providerRef: first.providerRef }),
      false,
      expect.objectContaining({ operationId: "computer.control-expire" }),
      "parked-lease",
    );
    expect(started.fresh).toBe(false);
    expect(destroy).toHaveBeenCalledOnce();
    expect(row).toMatchObject({
      state: "running",
      providerRef: started.providerRef,
      ...releasedControl,
    });
    expect(
      new TextDecoder().decode(await deps.sandbox.readFile(started, "notes.txt", context)),
    ).toBe("live work");
  });

  it("refuses Reset while a suspend claim is still live", async () => {
    const { deps, row, computer } = await fixture();
    row.state = "suspending";
    row.updatedAt = new Date();
    const destroy = vi.spyOn(deps.sandbox, "destroy");
    await expect(replaceComputer(deps, row.id, "reset", context)).rejects.toBeInstanceOf(
      ComputerBusyError,
    );
    expect(destroy).not.toHaveBeenCalled();
    expect(computer.updateMany).not.toHaveBeenCalled();
    expect(row.state).toBe("suspending");
  });

  it("refuses Reset while a parked suspend claim is still live", async () => {
    const { deps, row, computer } = await parkedSuspending();
    row.updatedAt = new Date();
    const destroy = vi.spyOn(deps.sandbox, "destroy");
    await expect(replaceComputer(deps, row.id, "reset", context)).rejects.toBeInstanceOf(
      ComputerBusyError,
    );
    expect(destroy).not.toHaveBeenCalled();
    expect(computer.updateMany).not.toHaveBeenCalled();
    expect(row).toMatchObject({
      state: "suspending",
      ...parkedControl(),
    });
  });

  it("resets a missing computer after idempotent provider teardown", async () => {
    const { deps, row, first } = await fixture();
    await deps.sandbox.destroy(first, context);
    const updated = await replaceComputer(deps, row.id, "reset", context);
    expect(updated.fresh).toBe(true);
    expect(row).toMatchObject({ state: "running", providerRef: updated.providerRef });
    expect(
      new TextDecoder().decode(await deps.sandbox.readFile(updated, "notes.txt", context)),
    ).toBe("checkpoint");
  });

  it("preserves the reference when reset teardown fails ambiguously", async () => {
    const { deps, row, first } = await fixture();
    const failure = new Error("404: configuration file not found");
    vi.spyOn(deps.sandbox, "destroy").mockRejectedValue(failure);
    const provision = vi.spyOn(deps.sandbox, "provision");
    await expect(replaceComputer(deps, row.id, "reset", context)).rejects.toBe(failure);
    expect(provision).not.toHaveBeenCalled();
    expect(row.providerRef).toBe(first.providerRef);
  });

  it("saves live work before recovering a computer whose update failed while saving", async () => {
    const { deps, row, first } = await fixture();
    const failure = new Error("workspace export failed");
    vi.spyOn(deps.sandbox, "exportWorkspace").mockImplementationOnce(async function* () {
      yield { path: "notes.txt", content: new TextEncoder().encode("incomplete checkpoint") };
      throw failure;
    });
    await expect(replaceComputer(deps, row.id, "update", context)).rejects.toBe(failure);
    expect(row).toMatchObject({ state: "running", providerRef: first.providerRef });

    const recovered = await replaceComputer(deps, row.id, "recover", context);
    expect(row).toMatchObject({ state: "running", providerRef: recovered.providerRef });
    expect(await deps.home.readFile("bot", "notes.txt", context)).toBe("live work");
    expect(
      new TextDecoder().decode(await deps.sandbox.readFile(recovered, "notes.txt", context)),
    ).toBe("live work");
  });

  it("keeps a computer running when its update is interrupted before teardown", async () => {
    const { deps, row, first } = await fixture();
    const interrupted = new Error("Computer update interrupted");
    const destroy = vi.spyOn(deps.sandbox, "destroy");
    await expect(
      replaceComputer(deps, row.id, "update", context, "none", async (stage) => {
        if (stage === "recreating") throw interrupted;
      }),
    ).rejects.toBe(interrupted);
    expect(destroy).not.toHaveBeenCalled();
    expect(row).toMatchObject({ state: "running", providerRef: first.providerRef });
  });

  it("stops Recover instead of skipping its save when saving cannot be reported", async () => {
    const { deps, row, first } = await fixture();
    const blip = new Error("database unavailable");
    const exportWorkspace = vi.spyOn(deps.sandbox, "exportWorkspace");
    const destroy = vi.spyOn(deps.sandbox, "destroy");
    await expect(
      replaceComputer(deps, row.id, "recover", context, "none", async (stage) => {
        if (stage === "saving") throw blip;
      }),
    ).rejects.toBe(blip);
    expect(exportWorkspace).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
    expect(row).toMatchObject({ state: "running", providerRef: first.providerRef });
    expect(new TextDecoder().decode(await deps.sandbox.readFile(first, "notes.txt", context))).toBe(
      "live work",
    );
  });

  it("stops Recover instead of rebuilding when its save cannot be recorded", async () => {
    const { deps, row, first, computer } = await fixture();
    const blip = new Error("database unavailable");
    const record = computer.updateMany.getMockImplementation()!;
    computer.updateMany.mockImplementation(async (args) => {
      if ("homeRevision" in args.data) throw blip;
      return record(args);
    });
    const destroy = vi.spyOn(deps.sandbox, "destroy");
    await expect(replaceComputer(deps, row.id, "recover", context)).rejects.toBe(blip);
    expect(destroy).not.toHaveBeenCalled();
    expect(row).toMatchObject({ state: "running", providerRef: first.providerRef });
    expect(new TextDecoder().decode(await deps.sandbox.readFile(first, "notes.txt", context))).toBe(
      "live work",
    );
  });

  it("records nothing for a save Recover skipped", async () => {
    const { deps, row, computer } = await fixture();
    vi.spyOn(deps.sandbox, "exportWorkspace").mockImplementationOnce(async function* () {
      yield { path: "notes.txt", content: new TextEncoder().encode("incomplete checkpoint") };
      throw new Error("export process killed");
    });
    const recovered = await replaceComputer(deps, row.id, "recover", context);
    expect(row).toMatchObject({ state: "running", providerRef: recovered.providerRef });
    for (const [args] of computer.updateMany.mock.calls) {
      expect(args.data).not.toHaveProperty("homeRevisionAt");
    }
    expect(await deps.home.readFile("bot", "notes.txt", context)).toBe("checkpoint");
  });

  it("stops Recover instead of rebuilding when it cannot store the exported files", async () => {
    const { deps, row, first } = await fixture();
    const blip = new Error("object storage unavailable");
    vi.spyOn(deps.home, "commit").mockRejectedValueOnce(blip);
    const destroy = vi.spyOn(deps.sandbox, "destroy");
    await expect(replaceComputer(deps, row.id, "recover", context)).rejects.toBe(blip);
    expect(destroy).not.toHaveBeenCalled();
    expect(row).toMatchObject({ state: "running", providerRef: first.providerRef });
    expect(new TextDecoder().decode(await deps.sandbox.readFile(first, "notes.txt", context))).toBe(
      "live work",
    );
  });

  it("stops a replacement whose save another writer overtook", async () => {
    const { deps, row, first, computer } = await fixture();
    const record = computer.updateMany.getMockImplementation()!;
    computer.updateMany.mockImplementation(async (args) =>
      "homeRevision" in args.data ? { count: 0 } : record(args),
    );
    const destroy = vi.spyOn(deps.sandbox, "destroy");
    await expect(replaceComputer(deps, row.id, "recover", context)).rejects.toBeInstanceOf(
      ComputerBusyError,
    );
    expect(destroy).not.toHaveBeenCalled();
    expect(row).toMatchObject({ state: "running", providerRef: first.providerRef });
  });

  it("stops Recover instead of rebuilding when it cannot look up deleted bots' folders", async () => {
    const { deps, row, first } = await fixture();
    row.scope = "team";
    const blip = new Error("database unavailable");
    Object.assign(deps.prisma, {
      botDeletion: { findMany: vi.fn().mockRejectedValue(blip) },
    });
    const destroy = vi.spyOn(deps.sandbox, "destroy");
    await expect(replaceComputer(deps, row.id, "recover", context)).rejects.toBe(blip);
    expect(destroy).not.toHaveBeenCalled();
    expect(row).toMatchObject({ state: "running", providerRef: first.providerRef });
  });

  it("records an error when an update fails once teardown has started", async () => {
    const { deps, row, first } = await fixture();
    const failure = new Error("sandbox destroy failed: 500");
    vi.spyOn(deps.sandbox, "destroy").mockRejectedValueOnce(failure);
    await expect(replaceComputer(deps, row.id, "update", context)).rejects.toBe(failure);
    expect(row).toMatchObject({ state: "error", providerRef: first.providerRef });
  });

  it("keeps the reference for a retry when Recover cannot delete the old sandbox", async () => {
    const { deps, row, first } = await fixture();
    const failure = new Error("sandbox destroy failed: 500");
    const destroy = vi.spyOn(deps.sandbox, "destroy").mockRejectedValueOnce(failure);
    const provision = vi.spyOn(deps.sandbox, "provision");
    await expect(replaceComputer(deps, row.id, "recover", context)).rejects.toBe(failure);
    expect(provision).not.toHaveBeenCalled();
    expect(row).toMatchObject({ state: "error", providerRef: first.providerRef });

    const recovered = await replaceComputer(deps, row.id, "recover", context);
    expect(destroy).toHaveBeenCalledTimes(2);
    expect(provision).toHaveBeenCalledOnce();
    expect(row).toMatchObject({ state: "running", providerRef: recovered.providerRef });
  });

  it("recovers past teardown of a sandbox the provider reports gone", async () => {
    const { deps, row } = await fixture();
    const gone = Object.assign(new Error("gone"), { name: "SandboxNotFoundError" });
    vi.spyOn(deps.sandbox, "destroy").mockRejectedValue(gone);
    const provision = vi.spyOn(deps.sandbox, "provision");
    const recovered = await replaceComputer(deps, row.id, "recover", context);
    expect(provision).toHaveBeenCalledOnce();
    expect(row).toMatchObject({ state: "running", providerRef: recovered.providerRef });
  });
});
