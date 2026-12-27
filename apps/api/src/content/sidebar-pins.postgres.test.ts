import { randomUUID } from "node:crypto";
import type { Actor } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  archiveCollection,
  asSystem,
  createDb,
  pageChangesScope,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getPageSummary, listChatPagePins, pinPage } from "./pages.js";
import {
  listSidebarPins,
  pinSidebarTarget,
  reorderSidebarPins,
  unpinSidebarTarget,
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

  it("keeps a page in either destination when the other is toggled", async () => {
    const actor = actorFor(owner, "owner@rakazo.test");
    const page = await createPage(owner, "Roadmap");
    const bot = await system.bot.create({
      data: { spaceId: owner.spaceId, userId: owner.userId, name: "Planner", color: "blue" },
    });
    await system.page.update({ where: { id: page.id }, data: { botId: bot.id } });
    await runAsTenant({ spaceId: owner.spaceId, userId: owner.userId }, async () => {
      const chat = () => listChatPagePins(prisma, actor, { botId: bot.id });
      await pinPage(prisma, actor, page.id, true, undefined, "chat");
      expect(await chat()).toEqual([page]);
      expect(await listChatPagePins(prisma, actor, { botId: "another" })).toEqual([]);
      expect(await listSidebarPins(prisma, actor)).toEqual([]);
      await pinPage(prisma, actor, page.id, true);
      expect(await getPageSummary(prisma, actor, page.id)).toMatchObject({
        pinned: true,
        chatPinned: true,
      });
      await unpinSidebarTarget(prisma, actor, { pageId: page.id });
      expect(await chat()).toEqual([page]);
      await pinPage(prisma, actor, page.id, true);
      await pinPage(prisma, actor, page.id, false, undefined, "chat");
      expect(await chat()).toEqual([]);
      expect(await listSidebarPins(prisma, actor)).toHaveLength(1);
    });
  });

  it("pins, reorders, unpins, keeps the page summary in step, and signals pins changes", async () => {
    const actor = actorFor(owner, "owner@rakazo.test");
    const pageA = await createPage(owner, "Roadmap");
    const pageB = await createPage(owner, "Metrics");
    const publishSpaceChange = vi.fn(async () => {});
    const events = { publishSpaceChange } as never;

    await runAsTenant({ spaceId: owner.spaceId, userId: owner.userId }, async () => {
      const pinA = await pinSidebarTarget(prisma, actor, { pageId: pageA.id }, events);
      const pinB = await pinSidebarTarget(prisma, actor, { pageId: pageB.id }, events);
      publishSpaceChange.mockClear();
      // Idempotent pin returns existing row without duplicating.
      const pinAAgain = await pinSidebarTarget(prisma, actor, { pageId: pageA.id }, events);
      expect(pinAAgain.id).toBe(pinA.id);
      expect(publishSpaceChange).not.toHaveBeenCalled();

      const listed = await listSidebarPins(prisma, actor);
      expect(listed.map((p) => p.page?.title)).toEqual(["Roadmap", "Metrics"]);

      // Reorder swaps Metrics before Roadmap.
      const reordered = await reorderSidebarPins(prisma, actor, [pinB.id, pinA.id], events);
      expect(reordered.map((p) => p.page?.title)).toEqual(["Metrics", "Roadmap"]);

      // Invalid reorder raises ClientError.
      await expect(reorderSidebarPins(prisma, actor, [pinA.id, pinA.id], events)).rejects.toThrow(
        ClientError,
      );

      // Unpin removes the row.
      await unpinSidebarTarget(prisma, actor, { pageId: pageA.id }, events);
      const afterUnpin = await listSidebarPins(prisma, actor);
      expect(afterUnpin.map((p) => p.page?.title)).toEqual(["Metrics"]);
      expect((await getPageSummary(prisma, actor, pageA.id)).pinned).toBe(false);

      // Both APIs read and write the same ordered list.
      expect((await pinPage(prisma, actor, pageA.id, true, events)).pinned).toBe(true);
      const afterPagePin = await listSidebarPins(prisma, actor);
      expect(afterPagePin.map((p) => p.page?.title)).toEqual(["Metrics", "Roadmap"]);
    });

    expect(publishSpaceChange).toHaveBeenCalledWith(owner.spaceId, "pins");
  });

  it("serializes mixed appends and keeps omitted slots during a partial reorder", async () => {
    const actor = actorFor(owner, "owner@rakazo.test");
    const a = await createPage(owner, "A");
    const b = await createPage(owner, "B");
    const collection = await system.collection.create({
      data: { spaceId: owner.spaceId, name: "Projects", fields: [], views: [] },
    });
    await runAsTenant({ spaceId: owner.spaceId, userId: owner.userId }, async () => {
      const [first, middle, last] = await Promise.all([
        pinSidebarTarget(prisma, actor, { pageId: a.id }),
        pinSidebarTarget(prisma, actor, { collectionId: collection.id }),
        pinSidebarTarget(prisma, actor, { pageId: b.id }),
      ]);
      expect(new Set([first.position, middle.position, last.position]).size).toBe(3);
      await reorderSidebarPins(prisma, actor, [first.id, middle.id, last.id]);
      const rows = await reorderSidebarPins(prisma, actor, [last.id, first.id]);
      expect(rows.map((p) => p.id)).toEqual([last.id, middle.id, first.id]);
      expect(new Set(rows.map((p) => p.position)).size).toBe(3);
      await archiveCollection(prisma, actor, collection.id);
      expect(await prisma.sidebarPin.count({ where: { collectionId: collection.id } })).toBe(0);
      await expect(
        pinSidebarTarget(prisma, actor, { collectionId: collection.id }),
      ).rejects.toMatchObject({ kind: "NOT_FOUND" });
    });
  });

  it("shares the final slot across page and collection writers and allows retries at capacity", async () => {
    const actor = actorFor(owner, "owner@rakazo.test");
    const scope = { spaceId: owner.spaceId, userId: owner.userId };
    const pages = await system.page.createManyAndReturn({
      data: Array.from({ length: 199 }, (_, i) => ({ ...scope, title: String(i) })),
      select: { id: true },
    });
    await system.sidebarPin.createMany({
      data: pages.map(({ id }, i) => ({ ...scope, pageId: id, position: (i + 1) * 1024 })),
    });
    const page = await createPage(owner, "Last");
    const collection = await system.collection.create({
      data: { spaceId: owner.spaceId, name: "Last", fields: [], views: [] },
    });
    await runAsTenant(scope, async () => {
      const results = await Promise.allSettled([
        pinPage(prisma, actor, page.id, true),
        pinSidebarTarget(prisma, actor, { collectionId: collection.id }),
      ]);
      expect(results.filter((r) => r.status === "rejected")).toMatchObject([
        { reason: { kind: "BAD_REQUEST" } },
      ]);
      expect(await prisma.sidebarPin.count({ where: scope })).toBe(200);
      await pinSidebarTarget(prisma, actor, { pageId: pages[0]!.id });
    });
  });

  it("signals the owner once when both page APIs pin the same page", async () => {
    const actor = actorFor(owner, "owner@rakazo.test");
    const page = await createPage(owner, "Shared");
    const publishSpaceChange = vi.fn(async () => {});
    const events = { publishSpaceChange } as never;
    await runAsTenant({ spaceId: owner.spaceId, userId: owner.userId }, async () => {
      await Promise.all([
        pinPage(prisma, actor, page.id, true, events),
        pinSidebarTarget(prisma, actor, { pageId: page.id }, events),
      ]);
      expect(publishSpaceChange).toHaveBeenCalledTimes(2);
      expect(publishSpaceChange).toHaveBeenCalledWith(owner.spaceId, "pins");
      expect(publishSpaceChange).toHaveBeenCalledWith(pageChangesScope(owner.userId), "pages");
      await unpinSidebarTarget(prisma, actor, { pageId: page.id }, events);
      publishSpaceChange.mockClear();
      await pinPage(prisma, actor, page.id, false, events);
      expect(publishSpaceChange).not.toHaveBeenCalled();
    });
  });

  it("enforces space and user isolation via RLS and access checks", async () => {
    const ownerActor = actorFor(owner, "owner@rakazo.test");
    const outsiderActor = actorFor(outsider, "outsider@rakazo.test");
    const ownerPage = await createPage(owner, "Private plan");

    const pin = await runAsTenant({ spaceId: owner.spaceId, userId: owner.userId }, () =>
      pinSidebarTarget(prisma, ownerActor, { pageId: ownerPage.id }),
    );

    await runAsTenant({ spaceId: outsider.spaceId, userId: outsider.userId }, async () => {
      // RLS hides owner's pins from outsider.
      expect(await listSidebarPins(prisma, outsiderActor)).toEqual([]);
      // Outsider cannot pin owner's page.
      await expect(
        pinSidebarTarget(prisma, outsiderActor, { pageId: ownerPage.id }),
      ).rejects.toMatchObject({
        kind: "NOT_FOUND",
      });
      const privateCollection = await system.collection.create({
        data: {
          spaceId: outsider.spaceId,
          name: "Private",
          memberUserId: owner.userId,
          fields: [],
          views: [],
        },
      });
      await expect(
        pinSidebarTarget(prisma, outsiderActor, { collectionId: privateCollection.id }),
      ).rejects.toMatchObject({ kind: "NOT_FOUND" });
      // Outsider cannot reorder owner's pin.
      await expect(reorderSidebarPins(prisma, outsiderActor, [pin.id])).rejects.toMatchObject({
        kind: "BAD_REQUEST",
      });
      // Outsider unpinning owner's page does not affect owner's pin.
      await unpinSidebarTarget(prisma, outsiderActor, { pageId: ownerPage.id });
    });

    const stillPinned = await runAsTenant({ spaceId: owner.spaceId, userId: owner.userId }, () =>
      listSidebarPins(prisma, ownerActor),
    );
    expect(stillPinned.map((item) => item.id)).toEqual([pin.id]);
  });
});
