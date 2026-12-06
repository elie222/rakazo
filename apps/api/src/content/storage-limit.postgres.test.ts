import type { ArtifactStore } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { StorageFullError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  assertUserStorageAvailable,
  createDb,
  runAsTenant,
  userStorageUsedBytes,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOwnedArtifact } from "./artifacts.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("per-person storage limit (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const userId = `storage-user-${suffix}`;
  const otherUserId = `storage-other-${suffix}`;
  const organizationId = `storage-org-${suffix}`;
  const spaceId = `storage-space-${suffix}`;
  const secondSpaceId = `storage-space2-${suffix}`;
  const actor: Actor = {
    userId,
    spaceId,
    email: `${userId}@rakazo.test`,
    isDeploymentOwner: false,
  };
  let puts = 0;
  const artifacts = {
    async put() {
      puts += 1;
      return { id: `blob-${puts}` };
    },
    async remove() {},
  } as unknown as ArtifactStore;
  let prisma: PrismaClient;
  let system: PrismaClient;
  let close: () => Promise<void>;
  let botId: string;
  const row = (owner: string, space: string, size: number, name: string) =>
    system.artifact.create({
      data: {
        spaceId: space,
        userId: owner,
        botId,
        name,
        mimeType: "text/plain",
        size,
        hash: "h",
        storageKey: `key-${name}-${suffix}`,
      },
    });
  const upload = (limit: number | undefined, size: number, name: string) =>
    runAsTenant(actor, () =>
      createOwnedArtifact({ prisma, artifacts, userStorageLimitBytes: limit }, actor, {
        botId,
        name,
        mimeType: "text/plain",
        contentBase64: Buffer.alloc(size, "a").toString("base64"),
      }),
    );

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    system = asSystem(prisma);
    close = async () => {
      await db.prisma.$disconnect();
      await db.pool.end();
    };
    for (const id of [userId, otherUserId])
      await system.user.create({
        data: { id, name: id, email: `${id}@rakazo.test`, emailVerified: false },
      });
    await system.organization.create({
      data: {
        id: organizationId,
        name: "Storage Org",
        slug: organizationId,
        createdAt: new Date(),
      },
    });
    for (const id of [spaceId, secondSpaceId])
      await system.space.create({
        data: { id, organizationId, name: id, isDefault: id === spaceId },
      });
    botId = (await system.bot.create({ data: { spaceId, userId, name: "Chief", color: "blue" } }))
      .id;
    // Versions of one file and a file in another Space all count; another person's do not.
    await row(userId, spaceId, 1000, "a.txt");
    await row(userId, spaceId, 500, "a.txt");
    await row(userId, secondSpaceId, 250, "b.txt");
    await row(otherUserId, spaceId, 9_999_999, "theirs.txt");
    // A saved home counts once its stored revision has a size. A size left after the home was
    // removed does not.
    const home = (id: string, bytes: bigint | null, live: boolean) =>
      system.computer.create({
        data: {
          spaceId,
          userId,
          scopeKey: `${id}-${suffix}`,
          homeKey: `${id}-${suffix}`,
          kind: "fake",
          ...(live ? { homeStorageId: `${id}-store-${suffix}`, homeStorageRevision: "rev-1" } : {}),
          homeStorageBytes: bytes,
        },
      });
    await home("sized", 4000n, true);
    await home("unsized", null, false);
    await home("cleared", 9000n, false);
  });

  afterAll(async () => {
    if (!prisma) return;
    await system.organization.deleteMany({ where: { id: organizationId } });
    await system.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
    await close();
  });

  it("adds up every version in every Space plus the sized homes of the person only", async () => {
    expect(await userStorageUsedBytes(prisma, userId)).toBe(1000 + 500 + 250 + 4000);
    expect(await userStorageUsedBytes(prisma, otherUserId)).toBe(9_999_999);
  });

  it("allows exactly what fits and refuses one byte more with the usage in the message", async () => {
    await expect(
      assertUserStorageAvailable(prisma, userId, 5750 + 10, 10),
    ).resolves.toBeUndefined();
    await expect(assertUserStorageAvailable(prisma, userId, 5750 + 10, 11)).rejects.toMatchObject({
      kind: "FORBIDDEN",
      code: "STORAGE_FULL",
    });
    await expect(assertUserStorageAvailable(prisma, userId, undefined, 1e12)).resolves.toBe(
      undefined,
    );
  });

  it("refuses an upload past the limit before storing a blob, and accepts one that fits", async () => {
    const before = puts;
    await expect(upload(5800, 100, "big.txt")).rejects.toBeInstanceOf(StorageFullError);
    expect(puts).toBe(before);
    expect(await system.artifact.count({ where: { spaceId, name: "big.txt" } })).toBe(0);

    const created = await upload(5800, 50, "small.txt");
    expect(created.size).toBe(50);
    expect(puts).toBe(before + 1);
    expect(await userStorageUsedBytes(prisma, userId)).toBe(5800);
    await expect(upload(5800, 1, "one-more.txt")).rejects.toThrow(/Storage is full/);
  });

  it("takes no limit as no refusal", async () => {
    await expect(upload(undefined, 100, "free.txt")).resolves.toMatchObject({ size: 100 });
  });
});
