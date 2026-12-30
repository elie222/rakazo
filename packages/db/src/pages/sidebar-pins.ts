import type { SidebarPinTarget } from "@rakazo/contracts";
import { MAX_SIDEBAR_PINS } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma } from "../generated/prisma/client.js";
import type { ThreadEvents } from "../threads/events.js";
import { signalPageUsers } from "./page-collaboration.js";

type Scope = { spaceId: string; userId: string };
const POSITION_STEP = 1024;

export class SidebarPinLimitError extends ClientError {
  constructor() {
    super("BAD_REQUEST", `At most ${MAX_SIDEBAR_PINS} sidebar pins are allowed`);
  }
}

// A target lock alone cannot protect the last slot across different pages and collections.
// Page saves already hold the page lock, so always lock the target before the membership.
async function lockSidebar(tx: Prisma.TransactionClient, { spaceId, userId }: Scope) {
  const [member] = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "space_members" WHERE "spaceId" = ${spaceId} AND "userId" = ${userId}
    FOR NO KEY UPDATE
  `;
  if (!member) throw new ClientError("FORBIDDEN", "Not a member of this Space");
}

export async function setSidebarPin(
  tx: Prisma.TransactionClient,
  { spaceId, userId }: Scope,
  { pageId, collectionId }: SidebarPinTarget,
  pinned: boolean,
  restoredAt?: Date,
) {
  const scope = { spaceId, userId };
  if (Boolean(pageId) === Boolean(collectionId))
    throw new ClientError("BAD_REQUEST", "Provide either pageId or collectionId");
  if (pinned) {
    if (pageId) {
      const [page] = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "pages"
        WHERE "id" = ${pageId} AND "spaceId" = ${spaceId} AND "userId" = ${userId}
        FOR UPDATE
      `;
      if (!page) throw new ClientError("NOT_FOUND", "Item not found");
    } else {
      const [collection] = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "collections"
        WHERE "id" = ${collectionId} AND "spaceId" = ${spaceId} AND "archivedAt" IS NULL
          AND ("memberUserId" IS NULL OR "memberUserId" = ${userId})
        FOR UPDATE
      `;
      if (!collection) throw new ClientError("NOT_FOUND", "Collection not found");
    }
  }
  await lockSidebar(tx, scope);
  const where = { ...scope, pageId, collectionId };
  if (!pinned) {
    const deleted = await tx.sidebarPin.deleteMany({ where });
    return deleted.count > 0;
  }
  if (await tx.sidebarPin.findFirst({ where, select: { id: true } })) return false;
  const { _count, _max } = await tx.sidebarPin.aggregate({
    where: scope,
    _count: true,
    _max: { position: true },
  });
  // Restore every historical pin, including exports made before the limit was enforced.
  if (!restoredAt && _count >= MAX_SIDEBAR_PINS) throw new SidebarPinLimitError();
  await tx.sidebarPin.create({
    data: { ...where, position: (_max.position ?? 0) + POSITION_STEP, createdAt: restoredAt },
  });
  return true;
}

// Archiving holds the collection lock. Lock affected sidebars in a stable order
// before removing their pins, respecting the caller's row visibility.
export async function removeArchivedCollectionPins(
  tx: Prisma.TransactionClient,
  spaceId: string,
  collectionId: string,
) {
  const where = { spaceId, collectionId };
  await tx.$queryRaw`
    SELECT "id" FROM "space_members"
    WHERE "spaceId" = ${spaceId} AND "userId" IN (
      SELECT "userId" FROM "sidebar_pins" WHERE "spaceId" = ${spaceId} AND "collectionId" = ${collectionId}
    )
    ORDER BY "userId" FOR NO KEY UPDATE
  `;
  return tx.sidebarPin.deleteMany({ where });
}

export const sidebarPinOrder = [
  { position: "asc" },
  { createdAt: "asc" },
  { id: "asc" },
] satisfies Prisma.SidebarPinOrderByWithRelationInput[];

export async function orderSidebarPins(
  tx: Prisma.TransactionClient,
  { spaceId, userId }: Scope,
  ids: readonly string[],
) {
  const requested = new Set(ids);
  if (requested.size !== ids.length)
    throw new ClientError("BAD_REQUEST", "Duplicate pin id in order");
  await lockSidebar(tx, { spaceId, userId });
  const rows = await tx.sidebarPin.findMany({
    where: { spaceId, userId },
    orderBy: sidebarPinOrder,
    select: { id: true, position: true },
  });
  const positions = new Map(rows.map((row) => [row.id, row.position]));
  if (ids.some((id) => !positions.has(id)))
    throw new ClientError("BAD_REQUEST", "Pin not found in this Space");
  // Page-only clients reorder the slots they can see. Leave omitted items in place.
  let next = 0;
  let changed = false;
  for (const [index, row] of rows.entries()) {
    const id = requested.has(row.id) ? ids[next++]! : row.id;
    const position = (index + 1) * POSITION_STEP;
    if (positions.get(id) === position) continue;
    await tx.sidebarPin.update({ where: { id }, data: { position } });
    changed = true;
  }
  return changed;
}

export async function signalSidebarChange(
  events: ThreadEvents | undefined,
  scope: Scope,
  pagesChanged = false,
) {
  if (!events) return;
  await Promise.all([
    events.publishSpaceChange?.(scope.spaceId, "pins"),
    pagesChanged && signalPageUsers(events, [scope.userId]),
  ]);
}
