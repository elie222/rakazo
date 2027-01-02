import { bestEffort } from "@rakazo/logging";
import type { PrismaClient } from "../database/client.js";
import { retryWhileDatabaseUnavailable } from "../database/database-outage.js";
import { lockRows } from "../database/row-locks.js";
import { runAsSystem } from "../database/row-security.js";
import type { Prisma } from "../generated/prisma/client.js";
import { isSpaceMember } from "../spaces/space-members.js";
import type { ThreadEvents } from "../threads/events.js";

export const pageChangesScope = (userId: string) => `pages:${userId}`;

/** Longer than the model calls and the queue's backoff, including finalization attempts. */
export function pageRevisionPendingCutoff() {
  return new Date(Date.now() - 30 * 60_000);
}

export async function signalPageUsers(events: ThreadEvents, userIds: readonly (string | null)[]) {
  await Promise.all(
    [...new Set(userIds)]
      .filter((id) => id !== null)
      .map((id) => events.publishSpaceChange?.(pageChangesScope(id), "pages")),
  );
}

/** Everyone who may open a page now: its owner, the people granted and, when shared with it, its Space. */
export async function pageReaderIds(
  db: Pick<PrismaClient, "page" | "spaceMember">,
  pageId: string,
): Promise<string[]> {
  const page = await db.page.findUnique({
    where: { id: pageId },
    select: {
      userId: true,
      spaceId: true,
      visibility: true,
      spaceAccess: true,
      grants: { where: { user: verifiedPageAccount }, select: { userId: true } },
    },
  });
  if (!page) return [];
  if (page.visibility !== "people") return [page.userId];
  const members = page.spaceAccess
    ? await db.spaceMember.findMany({
        where: { spaceId: page.spaceId },
        select: { userId: true },
      })
    : [];
  return [
    page.userId,
    ...page.grants.flatMap(({ userId }) => (userId ? [userId] : [])),
    ...members.map(({ userId }) => userId),
  ];
}

export async function signalPage(
  prisma: PrismaClient,
  events: ThreadEvents,
  pageId: string,
  formerUsers: readonly string[] = [],
) {
  if (!events.publishSpaceChange) return;
  await bestEffort(
    "signal page reviewers",
    (async () => {
      const readers = await runAsSystem("find recipients of a page change", () =>
        retryWhileDatabaseUnavailable(() => pageReaderIds(prisma, pageId), {
          source: "page signal",
          waitMs: 15_000,
        }),
      );
      await signalPageUsers(events, [...formerUsers, ...readers]);
    })(),
  );
}

/** Serialize collaboration writes with page saves, visibility changes, and each other. */
export async function lockPage(tx: Prisma.TransactionClient, pageId: string) {
  await lockRows(tx, { pages: pageId });
}

export const activePageAccount = { deactivatedAt: null };
export const verifiedPageAccount = { ...activePageAccount, emailVerified: true };

export const pageGrantWhere = (userId: string): Prisma.PageGrantWhereInput => ({
  userId,
  user: verifiedPageAccount,
});

/** What a reader who does not own the page was given: by name, with the whole Space, or both. */
export function readerPageGrant(page: {
  spaceAccess: string | null;
  spaceFirstVersion: number | null;
  space: { memberships: unknown[] };
  grants: { id: string; firstVersion: number; access: string }[];
}): { id: string | null; firstVersion: number; canEdit: boolean } | undefined {
  const named = page.grants[0];
  const namedCanEdit = named?.access === "edit";
  if (!page.spaceAccess || page.space.memberships.length === 0)
    return named && { id: named.id, firstVersion: named.firstVersion, canEdit: namedCanEdit };
  const firstVersion = page.spaceFirstVersion ?? 1;
  return {
    id: named?.id ?? null,
    firstVersion: Math.min(firstVersion, named?.firstVersion ?? firstVersion),
    canEdit: page.spaceAccess === "edit" || namedCanEdit,
  };
}

export const pageRevisionBotSelect = {
  bot: { select: { id: true, spaceId: true, archivedAt: true } },
} satisfies Prisma.PageSelect;

export async function canPageRequestRevision(
  tx: Prisma.TransactionClient,
  page: Prisma.PageGetPayload<{
    select: typeof pageRevisionBotSelect & { spaceId: true; userId: true };
  }>,
) {
  if (!page.bot || page.bot.archivedAt || page.bot.spaceId !== page.spaceId) return false;
  return pageOwnerIsActive(tx, page);
}

/** A page reaches anyone but its owner only while the owner is an active member of its Space. */
export async function pageOwnerIsActive(
  db: Pick<Prisma.TransactionClient, "spaceMember">,
  page: { userId: string; spaceId: string },
) {
  return isSpaceMember(db, page, { activeAccount: true });
}

export const pageOwnerWhere = ({
  userId,
  spaceId,
}: {
  userId: string;
  spaceId: string;
}): Prisma.PageWhereInput => ({
  userId,
  spaceId,
  user: activePageAccount,
  space: { memberships: { some: { userId } } },
});

/** With the page locked, discard work authorized by the revoked grant before it can be published. */
export async function cancelPageGrantRequests(tx: Prisma.TransactionClient, grantIds: string[]) {
  if (!grantIds.length) return;
  await tx.pageRevisionRequest.updateMany({
    where: { grantId: { in: grantIds }, status: { in: ["pending", "ready"] } },
    data: { status: "cancelled", draftSource: null, draftCode: null },
  });
}
