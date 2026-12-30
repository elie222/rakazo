import { randomBytes } from "node:crypto";
import { deferred } from "@rakazo/core/test-async";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "./client.js";
import { createDb } from "./client.js";
import { lockRows } from "./row-locks.js";
import { asSystem } from "./row-security.js";

const databaseUrl = process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("lockRows (PostgreSQL)", () => {
  const prefix = `row-locks-${process.pid}-${randomBytes(3).toString("hex")}`;
  const organizationId = `${prefix}-org`;
  const [first, second] = [`${prefix}-a`, `${prefix}-b`];
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;

  beforeAll(async () => {
    db = createDb(databaseUrl!);
    prisma = asSystem(db.prisma);
    await prisma.organization.create({
      data: { id: organizationId, name: "Locks", slug: organizationId, createdAt: new Date() },
    });
    for (const id of [first, second])
      await prisma.space.create({ data: { id, organizationId, name: id } });
  });

  afterAll(async () => {
    if (!db) return;
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  const untilWaitingOnRowLock = () =>
    vi.waitFor(async () => {
      const [row] = await prisma.$queryRaw<Array<{ waiting: boolean }>>`
        SELECT EXISTS (
          SELECT 1 FROM pg_locks WHERE NOT granted AND locktype IN ('transactionid', 'tuple')
        ) AS waiting`;
      expect(row?.waiting).toBe(true);
    });

  it("lets transactions that name the same rows in opposite orders both commit", async () => {
    const holding = deferred<void>();
    const resume = deferred<void>();
    const ascending = prisma.$transaction(async (tx) => {
      await lockRows(tx, { spaces: first });
      holding.resolve();
      await resume.promise;
      await lockRows(tx, { spaces: second });
    });
    await holding.promise;
    const descending = prisma.$transaction((tx) => lockRows(tx, { spaces: [second, first] }));
    await untilWaitingOnRowLock();
    resume.resolve();
    await expect(Promise.all([ascending, descending])).resolves.toEqual([
      undefined,
      [first, second],
    ]);
  });

  it("allows another shared lock and prevents an exclusive lock on the same row", async () => {
    const holding = deferred<void>();
    const resume = deferred<void>();
    const reader = prisma.$transaction(async (tx) => {
      await lockRows(tx, { spaces: first }, { mode: "share" });
      holding.resolve();
      await resume.promise;
    });
    await holding.promise;
    try {
      await prisma.$transaction((tx) => lockRows(tx, { spaces: first }, { mode: "share" }));
      await expect(prisma.$queryRaw`
        SELECT id FROM spaces WHERE id = ${first} FOR UPDATE NOWAIT
      `).rejects.toThrow(/could not obtain lock/);
    } finally {
      resume.resolve();
      await reader;
    }
  });
});
