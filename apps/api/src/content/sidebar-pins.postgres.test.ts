import { randomUUID } from "node:crypto";
import type { Actor } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pinPage } from "./pages.js";
import {
  listSidebarPins,
  pinSidebarPage,
  pinSidebarTarget,
  reorderSidebarPins,
  unpinSidebarPage,
} from "./sidebar-pins.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(databaseUrl);

describe.skipIf(!enabled)("sidebar pins (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let system: PrismaClient;
  let close: () => Promise<void>;
  let owner: Awaited<ReturnType<typeof provisionMessagingIdentity>>;
  let outsider: Awaited<ReturnType<typeof provisionMessagingIdentity>>;

  const actorFor = (id: { spaceId: string; userId: string }, email: string): Actor => ({
    spaceId: id.spaceId,
    userId: id.userId,
    email,
    isDeploymentOwner: false,
  });

  beforeAll(() => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    system = asSystem(prisma);
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
  });

  afterAll(async () => {
    await close?.();
  });

  beforeEach(async () => {
    owner = await runAsSystem("test fixture", () =>
      provisionMessagingIdentity(prisma, {
        provider: "test",
        address: `sidebar-pins-owner-${randomUUID()}`,
      }),
    );
    outsider = await runAsSystem("test fixture", () =>
      provisionMessagingIdentity(prisma, {
        provider: "test",
        address: `sidebar-pins-other-${randomUUID()}`,
      }),
    );
  });

  afterEach(async () => {
    for (const id of [owner, outsider]) {
      await system.messagingIdentity.deleteMany({ where: { userId: id.userId } });
      await system.organization.deleteMany({ where: { id: id.spaceId } });
      await system.user.deleteMany({ where: { id: id.userId } });
    }
  });

  async function createPage(id: { spaceId: string; userId: string }, title: string) {
    return system.page.create({
      data: {
        spaceId: id.spaceId,
        userId: id.userId,
        title,
        versions: {
          create: {
            version: 1,
            title,
            source: "<Page />",
            code: "export default () => null;",
          },
        },
      },
      select: { id: true, title: true },
    });
  }

  it("pins, reorders, unpins, dual-writes Page.pinnedAt, and signals pins changes", async () => {
    const actor = actorFor(owner, "owner@rakazo.test");
    const pageA = await createPage(owner, "Roadmap");
    const pageB = await createPage(owner, "Metrics");
    const publishSpaceChange = vi.fn(async () => {});
    const events = { publishSpaceChange } as never;

    await runAsTenant({ spaceId: owner.spaceId, userId: owner.userId }, async () => {
      const pinA = await pinSidebarPage(prisma, actor, pageA.id, events);
      const pinB = await pinSidebarPage(prisma, actor, pageB.id, events);
      // Idempotent pin returns existing row without duplicating.
      const pinAAgain = await pinSidebarPage(prisma, actor, pageA.id, events);
      expect(pinAAgain.id).toBe(pinA.id);

      const listed = await listSidebarPins(prisma, actor);
      expect(listed.map((p) => p.page?.title)).toEqual(["Roadmap", "Metrics"]);

      // Dual-write compatibility: Page.pinnedAt is set.
      const dbPageA = await prisma.page.findUniqueOrThrow({
        where: { id: pageA.id },
        select: { pinnedAt: true },
      });
      expect(dbPageA.pinnedAt).not.toBeNull();

      // Reorder swaps Metrics before Roadmap.
      const reordered = await reorderSidebarPins(prisma, actor, [pinB.id, pinA.id], events);
      expect(reordered.map((p) => p.page?.title)).toEqual(["Metrics", "Roadmap"]);

      // Invalid reorder raises ClientError.
      await expect(reorderSidebarPins(prisma, actor, [pinA.id, pinA.id], events)).rejects.toThrow(
        ClientError,
      );

      // Unpin removes row and clears Page.pinnedAt.
      await unpinSidebarPage(prisma, actor, pageA.id, events);
      const afterUnpin = await listSidebarPins(prisma, actor);
      expect(afterUnpin.map((p) => p.page?.title)).toEqual(["Metrics"]);
      const dbPageAAfter = await prisma.page.findUniqueOrThrow({
        where: { id: pageA.id },
        select: { pinnedAt: true },
      });
      expect(dbPageAAfter.pinnedAt).toBeNull();

      // Legacy pinPage also syncs SidebarPin.
      await pinPage(prisma, actor, pageA.id, true, events);
      const afterLegacyPin = await listSidebarPins(prisma, actor);
      expect(afterLegacyPin.map((p) => p.page?.title)).toEqual(["Metrics", "Roadmap"]);
    });

    expect(publishSpaceChange).toHaveBeenCalledWith(owner.spaceId, "pins");
  });

  it("returns the winner pin when a concurrent insert wins the unique constraint", async () => {
    const actor = actorFor(owner, "owner@rakazo.test");
    const collection = await system.collection.create({
      data: { spaceId: owner.spaceId, name: "Contacts", fields: [], views: [] },
      select: { id: true },
    });

    // Hold an uncommitted pin so pinSidebarTarget misses it on its initial lookup
    // and blocks on the unique index until this transaction commits.
    let racing: ReturnType<typeof pinSidebarTarget> | undefined;
    let winnerId: string;
    try {
      winnerId = await system.$transaction(
        async (tx) => {
          const winner = await tx.sidebarPin.create({
            data: {
              spaceId: owner.spaceId,
              userId: owner.userId,
              collectionId: collection.id,
              position: 1024,
            },
            select: { id: true },
          });
          const [held] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
          racing = runAsTenant({ spaceId: owner.spaceId, userId: owner.userId }, () =>
            pinSidebarTarget(prisma, actor, { collectionId: collection.id }),
          );
          // Attach a rejection handler before vi.waitFor so an early failure does not
          // surface as an unhandled rejection; the await below still rethrows it.
          void racing.catch(() => {});
          await vi.waitFor(async () => {
            const [row] = await runAsSystem(
              "wait for concurrent pin insert to block on the uncommitted row",
              () =>
                prisma.$queryRaw<Array<{ waiters: number }>>`
                SELECT count(*)::int AS waiters
                FROM pg_stat_activity
                WHERE datname = current_database()
                  AND ${held!.pid}::int = ANY(pg_blocking_pids(pid))`,
            );
            expect(row?.waiters).toBeGreaterThanOrEqual(1);
          });
          return winner.id;
        },
        { timeout: 20_000 },
      );
    } catch (error) {
      await racing?.catch(() => undefined);
      throw error;
    }

    const pin = await racing!;
    expect(pin.id).toBe(winnerId);
    const listed = await runAsTenant({ spaceId: owner.spaceId, userId: owner.userId }, () =>
      listSidebarPins(prisma, actor, { includeCollections: true }),
    );
    expect(listed.map((row) => row.id)).toEqual([winnerId]);
  });

  it("enforces space and user isolation via RLS and access checks", async () => {
    const ownerActor = actorFor(owner, "owner@rakazo.test");
    const outsiderActor = actorFor(outsider, "outsider@rakazo.test");
    const ownerPage = await createPage(owner, "Private plan");

    const pin = await runAsTenant({ spaceId: owner.spaceId, userId: owner.userId }, () =>
      pinSidebarPage(prisma, ownerActor, ownerPage.id),
    );

    await runAsTenant({ spaceId: outsider.spaceId, userId: outsider.userId }, async () => {
      // RLS hides owner's pins from outsider.
      expect(await listSidebarPins(prisma, outsiderActor)).toEqual([]);
      // Outsider cannot pin owner's page.
      await expect(pinSidebarPage(prisma, outsiderActor, ownerPage.id)).rejects.toMatchObject({
        kind: "NOT_FOUND",
      });
      // Outsider cannot reorder owner's pin.
      await expect(reorderSidebarPins(prisma, outsiderActor, [pin.id])).rejects.toMatchObject({
        kind: "BAD_REQUEST",
      });
      // Outsider unpinning owner's page does not affect owner's pin.
      await unpinSidebarPage(prisma, outsiderActor, ownerPage.id);
    });

    const stillPinned = await runAsTenant({ spaceId: owner.spaceId, userId: owner.userId }, () =>
      listSidebarPins(prisma, ownerActor),
    );
    expect(stillPinned.map((item) => item.id)).toEqual([pin.id]);
  });
});
