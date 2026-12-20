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
import { getPageSummary, listChatPagePins, pinPage } from "./pages.js";
import {
  listSidebarPins,
  pinSidebarPage,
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
      await unpinSidebarPage(prisma, actor, page.id);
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
      const pinA = await pinSidebarPage(prisma, actor, pageA.id, events);
      const pinB = await pinSidebarPage(prisma, actor, pageB.id, events);
      // Idempotent pin returns existing row without duplicating.
      const pinAAgain = await pinSidebarPage(prisma, actor, pageA.id, events);
      expect(pinAAgain.id).toBe(pinA.id);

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
      await unpinSidebarPage(prisma, actor, pageA.id, events);
      const afterUnpin = await listSidebarPins(prisma, actor);
      expect(afterUnpin.map((p) => p.page?.title)).toEqual(["Metrics"]);
      expect((await getPageSummary(prisma, actor, pageA.id)).pinned).toBe(false);

      // Legacy pinPage also syncs SidebarPin.
      expect((await pinPage(prisma, actor, pageA.id, true, events)).pinned).toBe(true);
      const afterLegacyPin = await listSidebarPins(prisma, actor);
      expect(afterLegacyPin.map((p) => p.page?.title)).toEqual(["Metrics", "Roadmap"]);
    });

    expect(publishSpaceChange).toHaveBeenCalledWith(owner.spaceId, "pins");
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
