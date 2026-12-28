import type { Actor, Announcement, AnnouncementFeed, AnnouncementWrite } from "@rakazo/contracts";
import { ANNOUNCEMENT_LIST_MAX } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { isAdmin } from "../auth/admins.js";
import type { RouterDeps } from "../router.js";

type AdminDeps = Pick<RouterDeps, "prisma"> & { env: Pick<RouterDeps["env"], "adminEmails"> };

const announcementInclude = { author: { select: { name: true } } } as const;

function iso(value: Date): string {
  return value.toISOString();
}

function toAnnouncement(
  row: {
    id: string;
    title: string;
    body: string;
    pinned: boolean;
    createdAt: Date;
    updatedAt: Date;
    author: { name: string } | null;
  },
  lastReadAt: Date | null,
): Announcement {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    pinned: row.pinned,
    authorName: row.author?.name ?? null,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    unread: !lastReadAt || row.updatedAt > lastReadAt,
  };
}

async function lastReadAt(prisma: PrismaClient, userId: string): Promise<Date | null> {
  const read = await prisma.announcementRead.findUnique({
    where: { userId },
    select: { lastReadAt: true },
  });
  return read?.lastReadAt ?? null;
}

export async function listAnnouncements(deps: AdminDeps, actor: Actor): Promise<AnnouncementFeed> {
  const [rows, readAt, canManage] = await Promise.all([
    deps.prisma.announcement.findMany({
      orderBy: [{ pinned: "desc" }, { createdAt: "desc" }],
      take: ANNOUNCEMENT_LIST_MAX,
      include: announcementInclude,
    }),
    lastReadAt(deps.prisma, actor.userId),
    isAdmin(deps, actor.userId),
  ]);
  const items = rows.map((row) => toAnnouncement(row, readAt));
  return {
    items,
    unreadCount: items.filter((item) => item.unread).length,
    canManage,
  };
}

export async function markAnnouncementsRead(prisma: PrismaClient, actor: Actor): Promise<void> {
  const now = new Date();
  await prisma.announcementRead.upsert({
    where: { userId: actor.userId },
    create: { userId: actor.userId, lastReadAt: now },
    update: { lastReadAt: now },
  });
}

export async function createAnnouncement(
  prisma: PrismaClient,
  actor: Actor,
  input: AnnouncementWrite,
): Promise<Announcement> {
  const row = await runAsSystem("publish a deployment announcement", () =>
    prisma.announcement.create({
      data: {
        title: input.title,
        body: input.body,
        pinned: input.pinned ?? false,
        authorId: actor.userId,
      },
      include: announcementInclude,
    }),
  );
  return toAnnouncement(row, null);
}

export async function updateAnnouncement(
  prisma: PrismaClient,
  input: AnnouncementWrite & { id: string },
): Promise<Announcement> {
  const existing = await runAsSystem("edit a deployment announcement", () =>
    prisma.announcement.findUnique({ where: { id: input.id }, select: { id: true } }),
  );
  if (!existing) throw new ClientError("NOT_FOUND", "Announcement not found.");
  const row = await runAsSystem("edit a deployment announcement", () =>
    prisma.announcement.update({
      where: { id: input.id },
      data: {
        title: input.title,
        body: input.body,
        ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
      },
      include: announcementInclude,
    }),
  );
  return toAnnouncement(row, null);
}

export async function removeAnnouncement(prisma: PrismaClient, id: string): Promise<void> {
  const result = await runAsSystem("delete a deployment announcement", () =>
    prisma.announcement.deleteMany({ where: { id } }),
  );
  if (result.count === 0) throw new ClientError("NOT_FOUND", "Announcement not found.");
}
