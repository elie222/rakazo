import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtempDisposable, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PrismaClient, SpaceKeyRecord, SpaceKeyStore } from "@rakazo/db";
import {
  asSystem,
  ContentKeyRing,
  createDb,
  LocalKeyProvider,
  provisionMessagingIdentity,
  runAsSystem,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { withHomeEvictionLock } from "./home-cache-lock.js";
import {
  HomeSaveConflictError,
  ObjectAgentHomeStore,
  PrismaAgentHomeRecords,
} from "./home-object-store.js";
import { HomeRestoreRunningError, HomeVersionNotFoundError } from "./home-versions.js";

import { MemoryObjectStorage } from "./object-storage.test-support.js";

const url = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE === "1" && url ? describe : describe.skip;

describePostgres("agent home storage records (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let identity: { userId: string; spaceId: string };
  const address = `home-records-${randomUUID()}@rakazo.test`;

  beforeAll(async () => {
    db = createDb(url!);
    system = asSystem(db.prisma);
    identity = await runAsSystem("home storage records fixture", () =>
      provisionMessagingIdentity(db.prisma, { provider: "email", address }),
    );
  });

  afterAll(async () => {
    if (identity) {
      await system.messagingIdentity.deleteMany({ where: { address } });
      await system.organization.deleteMany({ where: { id: identity.spaceId } });
      await system.user.deleteMany({ where: { id: identity.userId } });
    }
    if (db) {
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });

  it("records a save without moving the stamp an idle suspension claimed", async () => {
    const homeKey = `home-records-${randomUUID()}`;
    const computer = await system.computer.create({
      data: {
        spaceId: identity.spaceId,
        userId: identity.userId,
        scopeKey: homeKey,
        homeKey,
        kind: "fake",
        state: "running",
      },
    });
    const claimedAt = new Date(computer.updatedAt.getTime() + 1_000);
    await system.computer.update({
      where: { id: computer.id },
      data: { state: "suspending", updatedAt: claimedAt },
    });
    const records = new PrismaAgentHomeRecords(db.prisma, memoryRing());

    const stored = await records.create(homeKey);
    expect(stored?.revision).toBeNull();
    const inventory = {
      bytes: 9,
      files: 2,
      largestFileBytes: 5,
      verifiedAt: claimedAt.toISOString(),
    };
    const claim = {
      state: "suspending" as const,
      updatedAt: { gte: computer.updatedAt, lt: claimedAt },
    };
    expect(
      await records.advance(homeKey, stored!.storageId, null, "stale", undefined, inventory, claim),
    ).toBe(false);
    expect(
      await records.advance(homeKey, stored!.storageId, null, "rev-1", undefined, inventory, {
        ...claim,
        updatedAt: { gte: claimedAt, lt: new Date(claimedAt.getTime() + 1000) },
      }),
    ).toBe(true);
    expect(
      await records.advance(homeKey, stored!.storageId, null, "rev-2", undefined, inventory),
    ).toBe(false);

    expect(
      await records.advance(
        homeKey,
        stored!.storageId,
        "rev-1",
        "recovered",
        {
          recoveryOf: "unsaved",
          isCurrent: async () => true,
          restoreId: null,
          writeProposal: async () => "recovered",
        },
        inventory,
      ),
    ).toBe(true);
    expect((await records.versions(homeKey))?.versions).toContainEqual(
      expect.objectContaining({ revision: "recovered" }),
    );
    const pooled = new PrismaAgentHomeRecords(db.prisma, memoryRing(), db.pool);
    expect(
      await pooled.advance(homeKey, stored!.storageId, "rev-1", "duplicate", {
        recoveryOf: "recovered",
        restoreId: null,
        isCurrent: async () => true,
        writeProposal: async () => {
          throw new Error("already recovered");
        },
      }),
    ).toBe(false);
    const finished = await system.computer.updateMany({
      where: { id: computer.id, state: "suspending", updatedAt: claimedAt },
      data: { state: "suspended" },
    });
    expect(finished.count).toBe(1);
    expect(
      (await system.computer.findUniqueOrThrow({ where: { id: computer.id } })).homeInventory,
    ).toEqual({ ...inventory, revision: "rev-1" });
    expect((await records.load(homeKey))?.revision).toBe("rev-1");
    const current = await records.withCacheLock(homeKey, (state) => state());
    expect(await withHomeEvictionLock(db.pool, homeKey, async (row) => row)).toEqual(current);
    expect(current).toMatchObject({
      kind: "fake",
      state: "suspended",
      storedRevision: "rev-1",
    });
  });

  it("refuses a save if another edit replaces the proposal before publication", async () => {
    const homeKey = randomUUID();
    await system.computer.create({
      data: {
        spaceId: identity.spaceId,
        userId: identity.userId,
        homeKey,
        scopeKey: homeKey,
        kind: "fake",
        state: "running",
      },
    });
    const records = new PrismaAgentHomeRecords(db.prisma, memoryRing(), db.pool);
    const { storageId } = (await records.create(homeKey))!;
    let marker = "original";
    const saved = await records.advance(homeKey, storageId, null, "checkpoint", {
      restoreId: null,
      isCurrent: async (expected = "original") => marker === expected,
      writeProposal: async () => {
        expect(await withHomeEvictionLock(db.pool, homeKey, async () => true)).toBeUndefined();
        marker = "newer edit";
        return "checkpoint";
      },
    });
    expect(marker).toBe("newer edit");
    expect(saved).toBe(false);
    expect((await records.load(homeKey))?.revision).toBeNull();
  });

  it("returns a usable connection after a cache operation fails", async () => {
    const records = new PrismaAgentHomeRecords(db.prisma, memoryRing(), db.pool);
    const key = randomUUID();
    const client = await db.pool.connect();
    client.release();
    await expect(
      records.withCacheLock(key, async () => {
        throw new Error("stale edit");
      }),
    ).rejects.toThrow("stale edit");
    const next = await db.pool.connect();
    try {
      expect(next).toBe(client);
      expect((await next.query("SELECT 1")).rowCount).toBe(1);
    } finally {
      next.release();
    }
  });

  it("bounds contention when another process holds a home cache lock", async () => {
    const records = new PrismaAgentHomeRecords(db.prisma, memoryRing(), db.pool);
    const key = randomUUID();
    await records.withCacheLock(key, async () => {
      await expect(records.withCacheLock(key, async () => "unexpected")).rejects.toThrow(
        "Home cache is busy",
      );
    });
    expect(await records.withCacheLock(key, async () => "released")).toBe("released");
  });

  it("holds off a boot claim and a reader until the cache has been detached", async () => {
    const homeKey = `cache-${randomUUID()}`;
    await system.computer.create({
      data: {
        userId: identity.userId,
        spaceId: identity.spaceId,
        scopeKey: homeKey,
        homeKey,
        kind: "fake",
        state: "stopped",
      },
    });
    const records = new PrismaAgentHomeRecords(db.prisma, memoryRing(), db.pool);
    await records.withCacheLock(homeKey, async (state) => {
      expect((await state())?.state).toBe("stopped");
      expect(await withHomeEvictionLock(db.pool, homeKey, async () => "detached")).toBeUndefined();
    });
    await runAsSystem("hold a lifecycle update during eviction", () =>
      db.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM computers WHERE "homeKey" = ${homeKey} FOR UPDATE`;
        expect(
          await withHomeEvictionLock(db.pool, homeKey, async () => "detached"),
        ).toBeUndefined();
      }),
    );
    await withHomeEvictionLock(db.pool, homeKey, async (current) => {
      expect(current?.state).toBe("stopped");
      await runAsSystem("check home eviction exclusion", async () => {
        const result = await db.pool.query(
          "SELECT pg_try_advisory_xact_lock(hashtext('home-cache'), hashtext($1)) AS acquired",
          [homeKey],
        );
        expect(result.rows[0].acquired).toBe(false);
        await expect(
          db.pool.query('SELECT id FROM computers WHERE "homeKey" = $1 FOR UPDATE NOWAIT', [
            homeKey,
          ]),
        ).rejects.toMatchObject({ code: "55P03" });
      });
    });
    await system.computer.update({ where: { homeKey }, data: { state: "booting" } });
  });

  it("leaves the revision where it was when its version cannot be recorded", async () => {
    const homeKey = `home-versions-${randomUUID()}`;
    await system.computer.create({
      data: {
        spaceId: identity.spaceId,
        userId: identity.userId,
        scopeKey: homeKey,
        homeKey,
        kind: "fake",
        state: "running",
      },
    });
    const records = new PrismaAgentHomeRecords(db.prisma, memoryRing());
    const { storageId } = (await records.create(homeKey))!;
    expect(await records.advance(homeKey, storageId, null, "rev-1")).toBe(true);
    const failing = new PrismaAgentHomeRecords(
      {
        computer: db.prisma.computer,
        computerHomeVersion: db.prisma.computerHomeVersion,
        $transaction: ((work: (tx: PrismaClient) => Promise<unknown>) =>
          db.prisma.$transaction((tx) =>
            work({
              computer: tx.computer,
              computerHomeVersion: {
                createMany: () => Promise.reject(new Error("connection lost")),
              },
            } as unknown as PrismaClient),
          )) as unknown as PrismaClient["$transaction"],
      },
      memoryRing(),
    );

    await expect(failing.advance(homeKey, storageId, "rev-1", "rev-2")).rejects.toThrow(
      "connection lost",
    );
    expect((await records.load(homeKey))?.revision).toBe("rev-1");
    expect(await records.advance(homeKey, storageId, "rev-1", "rev-2")).toBe(true);
    expect((await records.versions(homeKey))?.versions.map((v) => v.revision).sort()).toEqual([
      "rev-1",
      "rev-2",
    ]);
  });

  it("sweeps only the losing writer's parts after two incremental saves share a baseline", async () => {
    const homeKey = randomUUID();
    await system.computer.create({
      data: {
        spaceId: identity.spaceId,
        userId: identity.userId,
        scopeKey: homeKey,
        homeKey,
        kind: "fake",
        state: "suspended",
      },
    });
    await using temp = await mkdtempDisposable(join(tmpdir(), "home-writers-"));
    const records = new PrismaAgentHomeRecords(db.prisma, memoryRing());
    const storage = new MemoryObjectStorage();
    const host = (name: string) =>
      new ObjectAgentHomeStore(
        join(temp.path, name),
        storage,
        records,
        undefined,
        undefined,
        true,
        "true",
      );
    const context = {
      ...identity,
      operationId: "save",
      traceId: "test",
      signal: new AbortController().signal,
    };
    const payload = Buffer.alloc(2 * 1024 ** 2, 42);
    const save = async (name: string) => {
      const dir = join(temp.path, `stage-${name}`);
      await mkdir(dir);
      await writeFile(join(dir, "marker"), name);
      await writeFile(join(dir, "payload"), payload);
      return host(name).commit(homeKey, dir, context);
    };
    // Keep all three proposals in the same UTC baseline window.
    using clock = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 4, 10, 12));
    const base = await save("base");
    const initial = new Set(storage.objects.keys());
    const advance = records.advance.bind(records);
    let winner = "";
    let abandoned: string[] = [];
    vi.spyOn(records, "advance").mockImplementationOnce(async (...args) => {
      // The first upload has verified its parts but has not published its manifest.
      abandoned = [...storage.objects.keys()].filter(
        (key) => key.includes("/blocks/") && !initial.has(key),
      );
      winner = await save("winner");
      return advance(...args);
    });
    await expect(save("late")).rejects.toThrow(HomeSaveConflictError);
    expect(abandoned.length).toBeGreaterThan(0);
    expect((await records.load(homeKey))?.revision).toBe(winner);
    expect((await records.versions(homeKey))?.versions.map((v) => v.revision).sort()).toEqual(
      [base, winner].sort(),
    );
    clock.mockRestore();
    await host("sweeper").sweep(Date.now() + 48 * 3600000);
    for (const key of abandoned) expect(storage.objects.has(key)).toBe(false);
    const reads = vi.spyOn(storage, "get");
    const reader = host("cold");
    await reader.hydrate(homeKey);
    expect(reads.mock.calls.some(([key]) => key.includes("/blocks/") && initial.has(key))).toBe(
      true,
    );
    const home = reader.pathFor(homeKey);
    expect(await readFile(join(home, "marker"), "utf8")).toBe("winner");
    expect((await readFile(join(home, "payload"))).equals(payload)).toBe(true);
  });

  it("keeps versions across saves, prunes them and restores one", async () => {
    const homeKey = `home-versions-${randomUUID()}`;
    const computer = await system.computer.create({
      data: {
        spaceId: identity.spaceId,
        userId: identity.userId,
        scopeKey: homeKey,
        homeKey,
        kind: "fake",
        state: "running",
        providerRef: "machine-1",
      },
    });
    const records = new PrismaAgentHomeRecords(db.prisma, memoryRing());
    const { storageId } = (await records.create(homeKey))!;
    const revisions = ["rev-1", "rev-2", "rev-3", "rev-4", "rev-5"];
    let from: string | null = null;
    for (const revision of revisions) {
      expect(await records.advance(homeKey, storageId, from, revision)).toBe(true);
      from = revision;
    }
    const savedAt = (revision: string) =>
      new Date(Date.UTC(2026, 10, 19, 10) + revisions.indexOf(revision) * 60_000);
    for (const revision of revisions)
      await system.computerHomeVersion.updateMany({
        where: { storageId, revision },
        data: { savedAt: savedAt(revision) },
      });

    // The day's first save and the newest two stay.
    expect((await records.prune(homeKey, storageId, savedAt("rev-5"))).sort()).toEqual([
      "rev-2",
      "rev-3",
    ]);
    expect((await records.versions(homeKey))?.versions.map((v) => v.revision)).toEqual([
      "rev-5",
      "rev-4",
      "rev-1",
    ]);
    expect((await records.revisions([storageId])).get(storageId)).toEqual(
      new Set(["rev-1", "rev-4", "rev-5"]),
    );

    await expect(records.restore(homeKey, storageId, "rev-1")).rejects.toThrow(
      HomeRestoreRunningError,
    );
    await system.computer.update({ where: { id: computer.id }, data: { state: "suspended" } });
    await expect(records.restore(homeKey, storageId, "rev-2")).rejects.toThrow(
      HomeVersionNotFoundError,
    );
    await records.restore(homeKey, storageId, "rev-1");
    expect(
      await system.computer.findUniqueOrThrow({
        where: { id: computer.id },
        select: { homeStorageRevision: true, homeRevision: true, restorePending: true },
      }),
    ).toEqual({ homeStorageRevision: "rev-1", homeRevision: "rev-1", restorePending: true });
    // A cached writer that started on the same revision before the restore has lost its claim.
    expect(
      await records.advance(homeKey, storageId, "rev-1", "stale", {
        restoreId: null,
        isCurrent: async () => true,
        writeProposal: async () => "stale",
      }),
    ).toBe(false);
    // A prune right after never drops the restored revision, however old it is.
    expect(await records.prune(homeKey, storageId, savedAt("rev-5"))).toEqual([]);

    await system.computer.delete({ where: { id: computer.id } });
    expect(await system.computerHomeVersion.count({ where: { storageId } })).toBe(0);
  });
});

function memoryRing() {
  const keys: SpaceKeyRecord[] = [];
  const store: SpaceKeyStore = {
    forSpace: async (spaceId) => keys.filter((row) => row.spaceId === spaceId),
    byId: async (id) => keys.find((row) => row.id === id),
    insert: async (record) => {
      keys.push(record);
      return record;
    },
    rowContext: async () => undefined,
    sampleByMasterKey: async () => [],
  };
  return new ContentKeyRing(new LocalKeyProvider([{ id: "k1", key: randomBytes(32) }]), store);
}
