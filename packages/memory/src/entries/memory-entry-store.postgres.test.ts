import { MEMORY_ARCHIVE_PATH, MEMORY_INDEX_PATH } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, createDb, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemoryEntryStore } from "./memory-entry-store.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("MemoryEntryStore (PostgreSQL + RLS + encryption)", () => {
  const spaceId = "memory-entry-pg-space";
  const userId = "memory-entry-pg-user";
  const botId = "memory-entry-pg-bot";
  let prisma: PrismaClient;
  let store: MemoryEntryStore;
  let close: () => Promise<void>;

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    store = new MemoryEntryStore(prisma);
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    await asSystem(prisma).organization.create({
      data: {
        id: spaceId,
        name: "Memory Entry Test Org",
        slug: spaceId,
        createdAt: new Date(),
        spaces: {
          create: {
            id: spaceId,
            name: "Memory Entry Test Space",
            bots: {
              create: {
                id: botId,
                userId,
                name: "Entry Test Bot",
                color: "ink",
              },
            },
          },
        },
      },
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    try {
      await asSystem(prisma).organization.deleteMany({ where: { id: spaceId } });
    } finally {
      await close();
    }
  });

  it("persists encrypted entries, enforces RLS, projects documents, and supports search + cold delete", async () => {
    await runAsTenant({ spaceId, userId }, async () => {
      const addRes = await store.applyOperations({
        spaceId,
        userId,
        botId,
        scope: "bot",
        operations: [
          {
            action: "add",
            topic: "Credentials",
            importance: "low",
            content: "Temporary staging code 9058.",
          },
          {
            action: "add",
            topic: "Core",
            importance: "critical",
            content: "Always use metric units.",
          },
        ],
        today: "2026-12-01",
        now: new Date("2026-12-01T10:00:00Z"),
        maxL1Bytes: 80,
      });

      expect(addRes.ok).toBe(true);
      const state = await store.loadPromptState({
        spaceId,
        botId,
        today: "2026-12-01",
        now: new Date("2026-12-01T10:00:00Z"),
      });
      expect(state.botL1.map((e) => e.content)).toEqual(["Always use metric units."]);
      expect(state.coldTopics).toEqual([{ topic: "Credentials", count: 1 }]);

      const search = await store.searchEntries({ spaceId, botId, query: "9058" });
      expect(search.hits).toHaveLength(1);
      await store.recordHits(search.hits.map((h) => h.entry.id));

      const remove = await store.applyOperations({
        spaceId,
        userId,
        botId,
        scope: "bot",
        operations: [{ action: "remove", id: search.hits[0]!.entry.shortId }],
        today: "2026-12-01",
        seenEntryIds: [...state.seenEntryIds, ...search.hits.map((h) => h.entry.id)],
      });
      expect(remove.ok).toBe(true);

      const docs = await prisma.memoryDocument.findMany({ where: { spaceId, botId } });
      expect(docs.some((d) => d.path === MEMORY_INDEX_PATH)).toBe(true);
      expect(docs.some((d) => d.path === MEMORY_ARCHIVE_PATH)).toBe(false);

      // Replace b2 -> b3, then remove b3: cascade deletes b2 too and next add gets b4 (never reuses b3).
      const activeRule = state.botL1[0]!;
      const rep = await store.applyOperations({
        spaceId,
        userId,
        botId,
        scope: "bot",
        operations: [{ action: "replace", id: activeRule.shortId, content: "Use metric units." }],
        today: "2026-12-02",
        seenEntryIds: state.seenEntryIds,
      });
      expect(rep.ok).toBe(true);
      if (!rep.ok) return;
      expect(rep.replaced[0]?.current.shortId).toBe("b3");

      const rem = await store.applyOperations({
        spaceId,
        userId,
        botId,
        scope: "bot",
        operations: [{ action: "remove", id: "b3" }],
        today: "2026-12-03",
        seenEntryIds: rep.addedSeenEntryIds,
      });
      expect(rem.ok).toBe(true);
      expect(await prisma.memoryEntry.findMany({ where: { spaceId, botId } })).toHaveLength(0);

      const afterClear = await store.applyOperations({
        spaceId,
        userId,
        botId,
        scope: "bot",
        operations: [{ action: "add", content: "Fresh fact after clear." }],
        today: "2026-12-04",
      });
      expect(afterClear.ok).toBe(true);
      if (!afterClear.ok) return;
      expect(afterClear.created[0]?.shortId).toBe("b4");
    });
  });
});
