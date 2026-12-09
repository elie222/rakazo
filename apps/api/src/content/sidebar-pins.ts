import type { Actor, SidebarPin } from "@rakazo/contracts";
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
} satisfies Prisma.SidebarPinSelect;

type PinRow = Prisma.SidebarPinGetPayload<{ select: typeof pinSelect }>;

function toSidebarPin(row: PinRow): SidebarPin | null {
  if (!row.pageId || !row.page) return null;
  return {
    id: row.id,
    pageId: row.pageId,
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
  };
}

class SidebarPinNotFoundError extends ClientError {
  constructor() {
    super("NOT_FOUND", "Page not found");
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

export async function listSidebarPins(prisma: PrismaClient, actor: Actor): Promise<SidebarPin[]> {
  await requireSpaceMembership(prisma, actor);
  const rows = await prisma.sidebarPin.findMany({
    where: { spaceId: actor.spaceId, userId: actor.userId, pageId: { not: null } },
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
      // compat-shim(after v0.22.0): keep Page.pinnedAt in sync while the previous release still reads it.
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
    // compat-shim(after v0.22.0): keep Page.pinnedAt in sync while the previous release still reads it.
    if (page.pinnedAt === null) {
      await tx.page.update({ where: { id: page.id }, data: { pinnedAt: new Date() } });
    }
    return row;
  });

  await publishPinsChanged(prisma, events, actor, pageId);
  const pin = toSidebarPin(created);
  if (!pin) throw new SidebarPinNotFoundError();
  return pin;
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
    // compat-shim(after v0.22.0): clear Page.pinnedAt while the previous release still reads it.
    const cleared = await tx.page.updateMany({
      where: { id: pageId, spaceId: actor.spaceId, userId: actor.userId, pinnedAt: { not: null } },
      data: { pinnedAt: null },
    });
    return deleted.count > 0 || cleared.count > 0;
  });
  if (removed) await publishPinsChanged(prisma, events, actor, pageId);
  return { ok: true };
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
      where: { spaceId: actor.spaceId, userId: actor.userId, pageId: { not: null } },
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
