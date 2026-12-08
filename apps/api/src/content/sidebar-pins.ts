import type { Actor, SidebarPin, SidebarPinTarget } from "@rakazo/contracts";
import { PageIconColorSchema } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import { isUniqueViolation, signalPage } from "@rakazo/db";

const POSITION_STEP = 1024;
export const MAX_SIDEBAR_PINS = 200;

export class SidebarPinLimitError extends ClientError {
  constructor() {
    super("BAD_REQUEST", `At most ${MAX_SIDEBAR_PINS} sidebar pins are allowed`);
  }
}

const pinSelect = {
  id: true,
  pageId: true,
  collectionId: true,
  position: true,
  createdAt: true,
  page: {
    select: {
      id: true,
      title: true,
      icon: true,
      iconColor: true,
      botId: true,
      groupId: true,
    },
  },
  collection: {
    select: {
      id: true,
      name: true,
      icon: true,
      iconColor: true,
      kind: true,
      archivedAt: true,
    },
  },
} satisfies Prisma.SidebarPinSelect;

type PinRow = Prisma.SidebarPinGetPayload<{ select: typeof pinSelect }>;

function toSidebarPin(row: PinRow): SidebarPin | null {
  if (row.pageId && row.page) {
    return {
      id: row.id,
      pageId: row.pageId,
      collectionId: null,
      position: row.position,
      createdAt: row.createdAt.toISOString(),
      page: {
        id: row.page.id,
        title: row.page.title,
        icon: row.page.icon,
        iconColor: PageIconColorSchema.safeParse(row.page.iconColor).data ?? null,
        botId: row.page.botId,
        groupId: row.page.groupId,
      },
      collection: null,
    };
  }
  if (row.collectionId && row.collection && !row.collection.archivedAt) {
    return {
      id: row.id,
      pageId: null,
      collectionId: row.collectionId,
      position: row.position,
      createdAt: row.createdAt.toISOString(),
      page: null,
      collection: {
        id: row.collection.id,
        name: row.collection.name,
        icon: row.collection.icon,
        iconColor: PageIconColorSchema.safeParse(row.collection.iconColor).data ?? null,
        kind: row.collection.kind,
      },
    };
  }
  return null;
}

class SidebarPinNotFoundError extends ClientError {
  constructor(message = "Item not found") {
    super("NOT_FOUND", message);
  }
}

class SidebarPinOrderError extends ClientError {
  constructor(message = "Invalid pin order") {
    super("BAD_REQUEST", message);
  }
}

async function requireSpaceMembership(prisma: PrismaClient, actor: Actor) {
  const member = await prisma.spaceMember.findUnique({
    where: { spaceId_userId: { spaceId: actor.spaceId, userId: actor.userId } },
    select: { userId: true },
  });
  if (!member) throw new ClientError("FORBIDDEN", "Not a member of this Space");
}

async function publishPinsChanged(
  prisma: PrismaClient,
  events: ThreadEvents | undefined,
  actor: Actor,
  pageId?: string,
) {
  await events?.publishSpaceChange?.(actor.spaceId, "pins");
  if (events && pageId) await signalPage(prisma, events, pageId);
}

export async function listSidebarPins(
  prisma: PrismaClient,
  actor: Actor,
  options?: { includeCollections?: boolean },
): Promise<SidebarPin[]> {
  await requireSpaceMembership(prisma, actor);
  const includeCollections = options?.includeCollections ?? false;
  const rows = await prisma.sidebarPin.findMany({
    where: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      ...(includeCollections
        ? { OR: [{ pageId: { not: null } }, { collectionId: { not: null } }] }
        : { pageId: { not: null } }),
    },
    select: pinSelect,
    orderBy: [{ position: "asc" }, { createdAt: "asc" }],
  });
  return rows.flatMap((row) => {
    const pin = toSidebarPin(row);
    return pin ? [pin] : [];
  });
}

export async function pinSidebarPage(
  prisma: PrismaClient,
  actor: Actor,
  pageId: string,
  events?: ThreadEvents,
): Promise<SidebarPin> {
  await requireSpaceMembership(prisma, actor);

  const created = await prisma.$transaction(async (tx) => {
    const [page] = await tx.$queryRaw<Array<{ id: string; pinnedAt: Date | null }>>`
      SELECT "id", "pinnedAt" FROM "pages"
      WHERE "id" = ${pageId} AND "spaceId" = ${actor.spaceId} AND "userId" = ${actor.userId}
      FOR UPDATE
    `;
    if (!page) throw new SidebarPinNotFoundError();

    const existing = await tx.sidebarPin.findUnique({
      where: { userId_pageId: { userId: actor.userId, pageId: page.id } },
      select: pinSelect,
    });
    if (existing) {
      // compat-shim(after v0.21.0): keep Page.pinnedAt in sync while the previous release still reads it.
      if (page.pinnedAt === null) {
        await tx.page.update({ where: { id: page.id }, data: { pinnedAt: new Date() } });
      }
      return existing;
    }
    const count = await tx.sidebarPin.count({
      where: { spaceId: actor.spaceId, userId: actor.userId },
    });
    if (count >= MAX_SIDEBAR_PINS) throw new SidebarPinLimitError();
    const last = await tx.sidebarPin.findFirst({
      where: { spaceId: actor.spaceId, userId: actor.userId },
      orderBy: { position: "desc" },
      select: { position: true },
    });
    const position = (last?.position ?? 0) + POSITION_STEP;
    let row: PinRow;
    try {
      row = await tx.sidebarPin.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          pageId: page.id,
          position,
        },
        select: pinSelect,
      });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      row = await tx.sidebarPin.findUniqueOrThrow({
        where: { userId_pageId: { userId: actor.userId, pageId: page.id } },
        select: pinSelect,
      });
    }
    // compat-shim(after v0.21.0): keep Page.pinnedAt in sync while the previous release still reads it.
    if (page.pinnedAt === null) {
      await tx.page.update({ where: { id: page.id }, data: { pinnedAt: new Date() } });
    }
    return row;
  });

  await publishPinsChanged(prisma, events, actor, pageId);
  const pin = toSidebarPin(created);
  if (!pin) throw new SidebarPinNotFoundError("Page not found");
  return pin;
}

async function pinSidebarCollection(
  prisma: PrismaClient,
  actor: Actor,
  collectionId: string,
  events?: ThreadEvents,
): Promise<SidebarPin> {
  await requireSpaceMembership(prisma, actor);
  const collection = await prisma.collection.findFirst({
    where: {
      id: collectionId,
      spaceId: actor.spaceId,
      archivedAt: null,
      OR: [{ memberUserId: null }, { memberUserId: actor.userId }],
    },
    select: { id: true },
  });
  if (!collection) throw new SidebarPinNotFoundError("Collection not found");

  const created = await prisma.$transaction(async (tx) => {
    const existing = await tx.sidebarPin.findUnique({
      where: { userId_collectionId: { userId: actor.userId, collectionId: collection.id } },
      select: pinSelect,
    });
    if (existing) return existing;
    const count = await tx.sidebarPin.count({
      where: { spaceId: actor.spaceId, userId: actor.userId },
    });
    if (count >= MAX_SIDEBAR_PINS) throw new SidebarPinLimitError();
    const last = await tx.sidebarPin.findFirst({
      where: { spaceId: actor.spaceId, userId: actor.userId },
      orderBy: { position: "desc" },
      select: { position: true },
    });
    const position = (last?.position ?? 0) + POSITION_STEP;
    try {
      return await tx.sidebarPin.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          collectionId: collection.id,
          position,
        },
        select: pinSelect,
      });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      return tx.sidebarPin.findUniqueOrThrow({
        where: { userId_collectionId: { userId: actor.userId, collectionId: collection.id } },
        select: pinSelect,
      });
    }
  });

  await publishPinsChanged(prisma, events, actor);
  const pin = toSidebarPin(created);
  if (!pin) throw new SidebarPinNotFoundError("Collection not found");
  return pin;
}

export async function pinSidebarTarget(
  prisma: PrismaClient,
  actor: Actor,
  target: SidebarPinTarget,
  events?: ThreadEvents,
): Promise<SidebarPin> {
  if (target.pageId) return pinSidebarPage(prisma, actor, target.pageId, events);
  if (target.collectionId) return pinSidebarCollection(prisma, actor, target.collectionId, events);
  throw new ClientError("BAD_REQUEST", "Provide either pageId or collectionId");
}

export async function unpinSidebarPage(
  prisma: PrismaClient,
  actor: Actor,
  pageId: string,
  events?: ThreadEvents,
): Promise<{ ok: true }> {
  await requireSpaceMembership(prisma, actor);
  const removed = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`
      SELECT "id" FROM "pages"
      WHERE "id" = ${pageId} AND "spaceId" = ${actor.spaceId} AND "userId" = ${actor.userId}
      FOR UPDATE
    `;
    const deleted = await tx.sidebarPin.deleteMany({
      where: { spaceId: actor.spaceId, userId: actor.userId, pageId },
    });
    // compat-shim(after v0.21.0): clear Page.pinnedAt while the previous release still reads it.
    const cleared = await tx.page.updateMany({
      where: { id: pageId, spaceId: actor.spaceId, userId: actor.userId, pinnedAt: { not: null } },
      data: { pinnedAt: null },
    });
    return deleted.count > 0 || cleared.count > 0;
  });
  if (removed) await publishPinsChanged(prisma, events, actor, pageId);
  return { ok: true };
}

async function unpinSidebarCollection(
  prisma: PrismaClient,
  actor: Actor,
  collectionId: string,
  events?: ThreadEvents,
): Promise<{ ok: true }> {
  await requireSpaceMembership(prisma, actor);
  const deleted = await prisma.sidebarPin.deleteMany({
    where: { spaceId: actor.spaceId, userId: actor.userId, collectionId },
  });
  if (deleted.count > 0) await publishPinsChanged(prisma, events, actor);
  return { ok: true };
}

export async function unpinSidebarTarget(
  prisma: PrismaClient,
  actor: Actor,
  target: SidebarPinTarget,
  events?: ThreadEvents,
): Promise<{ ok: true }> {
  if (target.pageId) return unpinSidebarPage(prisma, actor, target.pageId, events);
  if (target.collectionId)
    return unpinSidebarCollection(prisma, actor, target.collectionId, events);
  throw new ClientError("BAD_REQUEST", "Provide either pageId or collectionId");
}

export async function reorderSidebarPins(
  prisma: PrismaClient,
  actor: Actor,
  pinIds: readonly string[],
  events?: ThreadEvents,
): Promise<SidebarPin[]> {
  await requireSpaceMembership(prisma, actor);
  const uniqueIds = new Set(pinIds);
  if (uniqueIds.size !== pinIds.length) {
    throw new SidebarPinOrderError("Duplicate pin id in order");
  }

  const reordered = await prisma.$transaction(async (tx) => {
    const existing = await tx.sidebarPin.findMany({
      where: { spaceId: actor.spaceId, userId: actor.userId, id: { in: [...uniqueIds] } },
      select: { id: true },
    });
    if (existing.length !== pinIds.length) {
      throw new SidebarPinOrderError("Pin not found in this Space");
    }
    for (const [index, id] of pinIds.entries()) {
      await tx.sidebarPin.update({
        where: { id },
        data: { position: (index + 1) * POSITION_STEP },
      });
    }
    return tx.sidebarPin.findMany({
      where: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        OR: [{ pageId: { not: null } }, { collectionId: { not: null } }],
      },
      select: pinSelect,
      orderBy: [{ position: "asc" }, { createdAt: "asc" }],
    });
  });

  await publishPinsChanged(prisma, events, actor);
  return reordered.flatMap((row) => {
    const pin = toSidebarPin(row);
    return pin ? [pin] : [];
  });
}
