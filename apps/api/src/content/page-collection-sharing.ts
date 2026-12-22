import type { PageCollectionBinding } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { CollectionActor, Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import { activePageAccount, isOwnerRole, requireVisibleCollection } from "@rakazo/db";
import { pageCollectionBindings } from "@rakazo/page-kit/compile";

type PageOwner = { spaceId: string; userId: string; memberUserId: string | null };
export type PageCollectionBindings = Record<string, PageCollectionBinding>;

export function pageBindings(source: string): PageCollectionBindings {
  try {
    return pageCollectionBindings(source);
  } catch {
    // Saved before the declaration was checked: it connects to nothing.
    return {};
  }
}

/**
 * Whose lists a page reaches: those its bot could see in the chat it was made in. The page's owner
 * shares exactly what the page declares, so readers use the owner's access and never their own.
 */
export const pageOwnerActor = (page: PageOwner): CollectionActor => ({
  spaceId: page.spaceId,
  userId: page.userId,
  spaceOnly: page.memberUserId === null,
  privateWritesOnly: page.memberUserId !== null,
});

/** The owner's role while they still belong to the Space; null once they left or were deactivated. */
export async function pageOwnerRole(
  db: Prisma.TransactionClient,
  page: PageOwner,
): Promise<string | null> {
  const member = await db.spaceMember.findFirst({
    where: {
      spaceId: page.spaceId,
      userId: page.userId,
      member: { user: activePageAccount },
    },
    select: { role: true },
  });
  return member?.role ?? null;
}

export const OUTSIDE_SHARING_REFUSAL =
  "Only an owner of this Space can share its lists with people outside it";

/** What the share controls say about the lists a page's current version connects to. */
export async function pageCollectionSharing(
  prisma: PrismaClient,
  page: PageOwner,
  source: string,
): Promise<{ lists: string[]; editable: boolean }> {
  const bindings = Object.values(pageBindings(source));
  if (bindings.length === 0) return { lists: [], editable: false };
  const actor = pageOwnerActor(page);
  const found = await Promise.all(
    [...new Set(bindings.map(({ collection }) => collection))].map((id) =>
      requireVisibleCollection(prisma, actor, id, { allowArchived: true }).catch(
        (error: unknown) => {
          if (error instanceof ClientError) return null;
          throw error;
        },
      ),
    ),
  );
  return {
    lists: found.flatMap((collection) => (collection ? [collection.name] : [])),
    editable: bindings.some(({ allow }) => allow?.length),
  };
}

/** Whether a version connects to any list, which a page anyone can open must not. */
export function connectsToCollections(source: string): boolean {
  return Object.keys(pageBindings(source)).length > 0;
}

/** Refuses sharing a Space-wide list outside its Space unless the page's owner owns the Space. */
export async function requireOutsideSharing(
  db: Prisma.TransactionClient,
  page: PageOwner & { id: string; currentVersion: number },
) {
  const version = await db.pageVersion.findUnique({
    where: { pageId_version: { pageId: page.id, version: page.currentVersion } },
    select: { source: true },
  });
  const ids = Object.values(pageBindings(version?.source ?? "")).map(
    ({ collection }) => collection,
  );
  if (ids.length === 0) return;
  const role = await pageOwnerRole(db, page);
  if (role !== null && isOwnerRole(role)) return;
  const spaceWide = await db.collection.count({
    where: { id: { in: ids }, spaceId: page.spaceId, memberUserId: null },
  });
  if (spaceWide) throw new ClientError("FORBIDDEN", OUTSIDE_SHARING_REFUSAL);
}

/** Open copies of the page read again what each reader may see and change. */
export async function signalPageAccess(events: ThreadEvents, spaceId: string) {
  await events.publishSpaceChange?.(spaceId, "collections");
}
