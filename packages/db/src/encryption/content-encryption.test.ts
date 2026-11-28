import { randomBytes } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { deferred } from "@rakazo/core/test-async";
import { Pool } from "pg";
import { afterAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "../database/client.js";
import {
  ColdContentKeyError,
  contentEncryptionOf,
  loadSpaceContentKeys,
  runWithWarmContentKeys,
  withContentEncryption,
} from "./content-encryption.js";
import type { SpaceKeyRecord, SpaceKeyStore } from "./content-keys.js";
import { ContentKeyRing, LocalKeyProvider } from "./content-keys.js";

// No query reaches the database: every case fails before the driver is used.
const pool = new Pool({ connectionString: "postgres://offline:offline@127.0.0.1:9/offline" });
const unreachable = () => Promise.reject(new Error("unexpected key store access"));
const store: SpaceKeyStore = {
  forSpace: unreachable,
  byId: unreachable,
  insert: unreachable,
  rowContext: unreachable,
  sampleByMasterKey: unreachable,
};
const ring = new ContentKeyRing(new LocalKeyProvider([{ id: "a", key: randomBytes(32) }]), store);
const prisma = withContentEncryption(new PrismaClient({ adapter: new PrismaPg(pool) }), ring);

afterAll(async () => {
  await pool.end();
});

describe("withContentEncryption", () => {
  it("exposes its key ring to raw-SQL readers and nothing to plain clients", () => {
    expect(contentEncryptionOf(prisma)?.ring).toBe(ring);
    expect(contentEncryptionOf({})).toBeUndefined();
  });

  it("rejects nested writes that would bypass encryption", async () => {
    await expect(
      prisma.thread.create({
        data: {
          spaceId: "s",
          userId: "u",
          messages: { create: { seq: 0, role: "user", blocks: [{ kind: "text", text: "x" }] } },
        },
      }),
    ).rejects.toThrow(/nested write/);
    await expect(
      prisma.thread.create({
        data: {
          spaceId: "s",
          userId: "u",
          messages: {
            createMany: { data: [{ seq: 0, role: "user", blocks: [{ kind: "text", text: "x" }] }] },
          },
        },
      }),
    ).rejects.toThrow(/nested write/);
    await expect(
      prisma.memoryDocument.update({
        where: { id: "doc" },
        data: { revisions: { create: { revision: 2, content: "x" } } },
      }),
    ).rejects.toThrow(/nested write/);
    await expect(
      prisma.thread.create({
        data: {
          spaceId: "s",
          userId: "u",
          tasks: {
            create: { spaceId: "s", botId: "b", userId: "u", prompt: "x", status: "queued" },
          },
        },
      }),
    ).rejects.toThrow(/nested write/);
  });

  it("requires encrypted updates to name one row by id", async () => {
    await expect(
      prisma.message.updateMany({ where: { threadId: "t" }, data: { blocks: [] } }),
    ).rejects.toThrow(/updated by id/);
    await expect(
      prisma.task.updateMany({ where: { runs: { some: { id: "r" } } }, data: { prompt: "x" } }),
    ).rejects.toThrow(/updated by id/);
    await expect(
      prisma.memoryDocument.upsert({
        where: { id: "doc" },
        create: { spaceId: "s", userId: "u", scope: "user", path: "p", content: "x" },
        update: { content: "x" },
      }),
    ).rejects.toThrow(/Upserts/);
  });

  it("forgets a deleted Space's keys, its own vault's included", async () => {
    const forget = vi.spyOn(ring, "forget");
    try {
      await prisma.space.delete({ where: { id: "space-gone" } }).catch(() => undefined);
      expect(forget.mock.calls).toEqual([["space-gone"], ["vault:space-gone"]]);
    } finally {
      forget.mockRestore();
    }
  });

  it("forgets a deleted member's account vault key", async () => {
    const forget = vi.spyOn(ring, "forget");
    try {
      await prisma.user.delete({ where: { id: "user-gone" } }).catch(() => undefined);
      expect(forget.mock.calls).toEqual([["user:user-gone"]]);
    } finally {
      forget.mockRestore();
    }
  });

  it("requires creates to name their owner", async () => {
    await expect(
      prisma.memoryRevision.create({ data: { revision: 1, content: "x" } as never }),
    ).rejects.toThrow(/documentId/);
  });
});

describe("withContentEncryption with encryption off", () => {
  // A recorder stands in for the driver, so the test sees exactly what would be written.
  // Query extensions run in the order they were added: encryption first, then this.
  const writes: unknown[] = [];
  const off = new ContentKeyRing(new LocalKeyProvider([{ id: "a", key: randomBytes(32) }]), store, {
    encryptWrites: false,
  });
  const plain = withContentEncryption(
    new PrismaClient({ adapter: new PrismaPg(pool) }),
    off,
  ).$extends({
    query: {
      $allModels: {
        async $allOperations({ args }) {
          const data = (args as { data?: object }).data;
          writes.push(data);
          return { id: "m1", threadId: "t", ...data };
        },
      },
    },
  }) as unknown as PrismaClient;

  it("stores new content as given, without touching keys", async () => {
    writes.length = 0;
    const blocks = [{ kind: "text", text: "plain words" }];
    await plain.message.create({ data: { threadId: "t", seq: 0, role: "user", blocks } });
    await plain.memoryDocument.create({
      data: { spaceId: "s", userId: "u", scope: "user", path: "p", content: "remember this" },
    });
    expect(writes).toEqual([
      { threadId: "t", seq: 0, role: "user", blocks },
      { spaceId: "s", userId: "u", scope: "user", path: "p", content: "remember this" },
    ]);
  });

  it("keeps plaintext that looks like ciphertext from being read as ciphertext", async () => {
    writes.length = 0;
    const forged = "rkz1:missing:AAAA";
    await plain.memoryDocument.create({
      data: { spaceId: "s", userId: "u", scope: "user", path: "p", content: forged },
    });
    await plain.memoryDocument.update({ where: { id: "m1" }, data: { content: forged } });
    expect(writes).toEqual([
      { spaceId: "s", userId: "u", scope: "user", path: "p", content: `\u200b${forged}` },
      { content: `\u200b${forged}` },
    ]);
  });

  it("drops the search tokens of a message rewritten in plaintext", async () => {
    writes.length = 0;
    await plain.message.update({ where: { id: "m1" }, data: { blocks: [] } });
    await plain.message.update({ where: { id: "m1" }, data: { role: "bot" } });
    expect(writes).toEqual([{ blocks: [], searchTokens: { set: [] } }, { role: "bot" }]);
  });

  it("still rejects writes that could not be encrypted once switched back on", async () => {
    await expect(
      plain.thread.create({
        data: {
          spaceId: "s",
          userId: "u",
          messages: { create: { seq: 0, role: "user", blocks: [{ kind: "text", text: "x" }] } },
        },
      }),
    ).rejects.toThrow(/nested write/);
  });
});

describe("withContentEncryption for bot inbox mail", () => {
  const records: SpaceKeyRecord[] = [];
  const memory: SpaceKeyStore = {
    forSpace: async (spaceId) => records.filter((record) => record.spaceId === spaceId),
    byId: async (id) => records.find((record) => record.id === id),
    insert: async (record) => {
      records.push(record);
      return record;
    },
    rowContext: unreachable,
    sampleByMasterKey: unreachable,
  };
  const keys = new ContentKeyRing(
    new LocalKeyProvider([{ id: "a", key: randomBytes(32) }]),
    memory,
  );
  const writes: Array<Record<string, unknown>> = [];
  const sealed = withContentEncryption(
    new PrismaClient({ adapter: new PrismaPg(pool) }),
    keys,
  ).$extends({
    query: {
      $allModels: {
        async $allOperations({ args }) {
          const data = (args as { data: Record<string, unknown> }).data;
          writes.push(data);
          return { ...data };
        },
      },
    },
  }) as unknown as PrismaClient;

  it("seals the sender, subject and text, and indexes them for search", async () => {
    const mail = {
      spaceId: "s",
      botId: "b",
      key: "k",
      fromAddress: "grace@harbor.test",
      fromName: "Grace",
      verified: true,
      to: ["scout@bots.test"],
      subject: "Pelican survey",
      text: "The pelicans nest on Friday",
    };
    const row = await sealed.botEmailMessage.create({ data: mail });
    expect(row).toMatchObject(mail);
    const stored = writes[0]!;
    for (const field of ["fromAddress", "fromName", "subject", "text"])
      expect(stored[field]).toMatch(/^rkz1:/);
    expect(stored.to).toEqual(mail.to);
    const tokens = new Set(stored.searchTokens as number[]);
    const encryption = contentEncryptionOf(sealed)!;
    for (const query of ["harbor", "grace", "pelic", "friday"]) {
      const [queryTokens] = await encryption.messageSearchTokens("s", query, "prefix");
      expect(queryTokens!.every((token) => tokens.has(token))).toBe(true);
    }
  });
});

describe("loadSpaceContentKeys", () => {
  it("loads a Space's keys ahead so sealing its rows asks the key manager nothing", async () => {
    const provider = new LocalKeyProvider([{ id: "a", key: randomBytes(32) }]);
    const record = {
      id: "key-1",
      spaceId: "s",
      version: 1,
      ...(await provider.wrap(randomBytes(32), { spaceId: "s", version: 1 })),
    };
    const forSpace = vi.fn(async (spaceId: string) => (spaceId === "s" ? [record] : []));
    const unwrap = vi.spyOn(provider, "unwrap");
    const warm = new ContentKeyRing(provider, { ...store, forSpace });
    const client = withContentEncryption(new PrismaClient({ adapter: new PrismaPg(pool) }), warm);

    await loadSpaceContentKeys(client, "s");
    await loadSpaceContentKeys(client, "new-space");
    expect(unwrap).toHaveBeenCalledTimes(1);

    await expect(warm.current("s")).resolves.toMatchObject({ id: "key-1" });
    expect(forSpace).toHaveBeenCalledTimes(2);
    expect(unwrap).toHaveBeenCalledTimes(1);
  });

  it("reloads keys that would expire before the transaction ends", async () => {
    vi.useFakeTimers();
    try {
      const provider = new LocalKeyProvider([{ id: "a", key: randomBytes(32) }]);
      const record = {
        id: "key-1",
        spaceId: "s",
        version: 1,
        ...(await provider.wrap(randomBytes(32), { spaceId: "s", version: 1 })),
      };
      const forSpace = vi.fn(async () => [record]);
      const unwrap = vi.spyOn(provider, "unwrap");
      const warm = new ContentKeyRing(provider, { ...store, forSpace }, { ttlMs: 60_000 });
      const client = withContentEncryption(new PrismaClient({ adapter: new PrismaPg(pool) }), warm);

      await loadSpaceContentKeys(client, "s");
      vi.advanceTimersByTime(10_000);
      await loadSpaceContentKeys(client, "s");
      expect(unwrap).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(40_000);
      const reload = deferred<(typeof record)[]>();
      forSpace.mockReturnValueOnce(reload.promise);
      const loading = loadSpaceContentKeys(client, "s");
      // Sealing meanwhile still finds the keys already in memory.
      await expect(warm.current("s")).resolves.toMatchObject({ id: "key-1" });
      reload.resolve([record]);
      await loading;
      expect(unwrap).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(40_000);
      await expect(warm.current("s")).resolves.toMatchObject({ id: "key-1" });
      expect(unwrap).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a key that cannot be loaded for the transaction to meet where it seals", async () => {
    const failing = new ContentKeyRing(new LocalKeyProvider([{ id: "a", key: randomBytes(32) }]), {
      ...store,
      forSpace: () => Promise.reject(new Error("key store unavailable")),
    });
    const client = withContentEncryption(
      new PrismaClient({ adapter: new PrismaPg(pool) }),
      failing,
    );
    await expect(loadSpaceContentKeys(client, "s")).resolves.toBeUndefined();
  });

  it("preloads keys for reads even when encryptWrites is off", async () => {
    const provider = new LocalKeyProvider([{ id: "a", key: randomBytes(32) }]);
    const record = {
      id: "key-1",
      spaceId: "s",
      version: 1,
      ...(await provider.wrap(randomBytes(32), { spaceId: "s", version: 1 })),
    };
    const unwrap = vi.spyOn(provider, "unwrap");
    const readOnly = new ContentKeyRing(
      provider,
      { ...store, forSpace: async (spaceId) => (spaceId === "s" ? [record] : []) },
      { encryptWrites: false },
    );
    const client = withContentEncryption(
      new PrismaClient({ adapter: new PrismaPg(pool) }),
      readOnly,
    );
    await loadSpaceContentKeys(client, "s");
    expect(unwrap).not.toHaveBeenCalled();
    await loadSpaceContentKeys(client, "s", { forReads: true });
    expect(unwrap).toHaveBeenCalledTimes(1);
  });

  it("unwraps newly rotated key versions for reads without re-unwrapping cached keys", async () => {
    const provider = new LocalKeyProvider([{ id: "a", key: randomBytes(32) }]);
    const v1 = {
      id: "key-1",
      spaceId: "s",
      version: 1,
      ...(await provider.wrap(randomBytes(32), { spaceId: "s", version: 1 })),
    };
    const v2 = {
      id: "key-2",
      spaceId: "s",
      version: 2,
      ...(await provider.wrap(randomBytes(32), { spaceId: "s", version: 2 })),
    };
    let stored = [v1];
    const unwrap = vi.spyOn(provider, "unwrap");
    const ring = new ContentKeyRing(provider, {
      ...store,
      forSpace: async (spaceId) => (spaceId === "s" ? stored : []),
    });
    const client = withContentEncryption(new PrismaClient({ adapter: new PrismaPg(pool) }), ring);

    await loadSpaceContentKeys(client, "s", { forReads: true });
    expect(unwrap).toHaveBeenCalledTimes(1);

    // Another process rotates the Space's key while v1 is still fresh in memory.
    stored = [v1, v2];
    await loadSpaceContentKeys(client, "s", { forReads: true });
    expect(unwrap).toHaveBeenCalledTimes(2);
    await expect(ring.byId("key-2")).resolves.toMatchObject({ id: "key-2", version: 2 });
    expect(unwrap).toHaveBeenCalledTimes(2);
  });

  it("does not join a stale in-flight preload when refreshing for reads after key rotation", async () => {
    const provider = new LocalKeyProvider([{ id: "a", key: randomBytes(32) }]);
    const v1 = {
      id: "key-1",
      spaceId: "s",
      version: 1,
      ...(await provider.wrap(randomBytes(32), { spaceId: "s", version: 1 })),
    };
    const v2 = {
      id: "key-2",
      spaceId: "s",
      version: 2,
      ...(await provider.wrap(randomBytes(32), { spaceId: "s", version: 2 })),
    };
    const firstScan = deferred<SpaceKeyRecord[]>();
    let scans = 0;
    const unwrap = vi.spyOn(provider, "unwrap");
    const ring = new ContentKeyRing(provider, {
      ...store,
      forSpace: async (spaceId) => {
        if (spaceId !== "s") return [];
        scans += 1;
        return scans === 1 ? firstScan.promise : [v1, v2];
      },
    });
    const client = withContentEncryption(new PrismaClient({ adapter: new PrismaPg(pool) }), ring);

    const staleWriteWarmup = loadSpaceContentKeys(client, "s");
    // Another process rotates to v2 while the first preload's scan is still in flight.
    const readRefresh = loadSpaceContentKeys(client, "s", { forReads: true });
    await readRefresh;
    firstScan.resolve([v1]);
    await staleWriteWarmup;

    expect(scans).toBe(2);
    expect(unwrap).toHaveBeenCalledTimes(2);
    await expect(ring.byId("key-2")).resolves.toMatchObject({ id: "key-2", version: 2 });
    expect(unwrap).toHaveBeenCalledTimes(2);
  });

  it("keeps a still-valid cached key available when a refresh warmup fails near expiry", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-11-28T10:00:00.000Z"));
      const provider = new LocalKeyProvider([{ id: "a", key: randomBytes(32) }]);
      const v1 = {
        id: "key-1",
        spaceId: "s",
        version: 1,
        ...(await provider.wrap(randomBytes(32), { spaceId: "s", version: 1 })),
      };
      const rawUnwrap = provider.unwrap.bind(provider);
      let failUnwrap = false;
      const unwrap = vi.spyOn(provider, "unwrap").mockImplementation(async (record, context) => {
        if (failUnwrap) throw new Error("KMS temporarily unavailable");
        return rawUnwrap(record, context);
      });
      const ring = new ContentKeyRing(
        provider,
        {
          ...store,
          forSpace: async (spaceId) => (spaceId === "s" ? [v1] : []),
          byId: async (id) => (id === v1.id ? v1 : undefined),
        },
        { ttlMs: 60_000, encryptWrites: false },
      );
      const client = withContentEncryption(new PrismaClient({ adapter: new PrismaPg(pool) }), ring);

      await loadSpaceContentKeys(client, "s", { forReads: true });
      expect(unwrap).toHaveBeenCalledTimes(1);

      // Advance to 25 seconds before expiry (inside the 30-second preload refresh window).
      vi.advanceTimersByTime(35_000);
      failUnwrap = true;
      await loadSpaceContentKeys(client, "s", { forReads: true });
      expect(unwrap).toHaveBeenCalledTimes(2);

      // The previously unwrapped key remains usable in memory until its actual TTL expires.
      expect(ring.cachedKey("key-1")).toMatchObject({ id: "key-1", version: 1 });
      await expect(ring.byId("key-1")).resolves.toMatchObject({ id: "key-1", version: 1 });
      expect(unwrap).toHaveBeenCalledTimes(2);

      // Once actual TTL expires, the key is evicted.
      vi.advanceTimersByTime(25_000);
      expect(ring.cachedKey("key-1")).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rolls back and warms newly rotated keys outside the transaction in runWithWarmContentKeys", async () => {
    const provider = new LocalKeyProvider([{ id: "a", key: randomBytes(32) }]);
    const v1 = {
      id: "key-1",
      spaceId: "s",
      version: 1,
      ...(await provider.wrap(randomBytes(32), { spaceId: "s", version: 1 })),
    };
    const v2 = {
      id: "key-2",
      spaceId: "s",
      version: 2,
      ...(await provider.wrap(randomBytes(32), { spaceId: "s", version: 2 })),
    };
    let stored = [v1];
    const allById = new Map([
      [v1.id, v1],
      [v2.id, v2],
    ]);
    let inTransaction = false;
    let unwrapsInTransaction = 0;
    const rawUnwrap = provider.unwrap.bind(provider);
    const unwrap = vi.spyOn(provider, "unwrap").mockImplementation(async (record, context) => {
      if (inTransaction) unwrapsInTransaction += 1;
      return rawUnwrap(record, context);
    });
    const ring = new ContentKeyRing(
      provider,
      {
        ...store,
        forSpace: async (spaceId) => (spaceId === "s" ? stored : []),
        byId: async (id) => allById.get(id),
        rowContext: async () => ({ spaceId: "s", owner: "thread-1" }),
      },
      { encryptWrites: false },
    );
    const client = withContentEncryption(new PrismaClient({ adapter: new PrismaPg(pool) }), ring);
    const encryption = contentEncryptionOf(client)!;

    // Seal a message row with v2 (created on another process after initial warmup).
    const otherRing = new ContentKeyRing(provider, {
      ...store,
      forSpace: async () => [v1, v2],
      byId: async (id) => allById.get(id),
      rowContext: async () => ({ spaceId: "s", owner: "thread-1" }),
    });
    const otherClient = withContentEncryption(
      new PrismaClient({ adapter: new PrismaPg(pool) }),
      otherRing,
    );
    const sealed = await contentEncryptionOf(otherClient)!.sealRow("Message", {
      id: "msg-1",
      threadId: "thread-1",
      spaceId: "s",
      blocks: [{ kind: "text", text: "secret approval" }],
    });
    unwrap.mockClear();

    let attempts = 0;
    const opened = await runWithWarmContentKeys(
      client,
      "s",
      async () => {
        attempts += 1;
        // Another process rotates and writes msg-1 with v2 after warmup finished.
        stored = [v1, v2];
        inTransaction = true;
        try {
          return await encryption.openRows("Message", [structuredClone(sealed)]);
        } finally {
          inTransaction = false;
        }
      },
      { forReads: true },
    );

    expect(attempts).toBe(2);
    expect(unwrapsInTransaction).toBe(0);
    expect(unwrap).toHaveBeenCalledTimes(2);
    expect(opened[0]?.blocks).toEqual([{ kind: "text", text: "secret approval" }]);
    // Ensure the ColdContentKeyError class is exported and typed cleanly.
    expect(new ColdContentKeyError(["key-2"]).keyIds).toEqual(["key-2"]);
  });

  it("does nothing for clients without content encryption", async () => {
    await expect(loadSpaceContentKeys({}, "s")).resolves.toBeUndefined();
  });
});
