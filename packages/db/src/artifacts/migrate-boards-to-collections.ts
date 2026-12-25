import { loadSpaceContentKeys } from "../encryption/content-encryption.js";
import type { Prisma, PrismaClient } from "../generated/prisma/client.js";

const MIGRATED_BOARD_COLLECTION_KIND = "migrated_board";

const MIGRATED_BOARD_FIELDS: Prisma.InputJsonValue = [
  { id: "ticket_id", name: "ID", type: "text" },
  { id: "title", name: "Title", type: "text", primary: true, required: true },
  {
    id: "status",
    name: "Status",
    type: "select",
    options: [
      { id: "todo", label: "To do" },
      { id: "doing", label: "In progress" },
      { id: "review", label: "In review" },
      { id: "blocked", label: "Blocked" },
      { id: "done", label: "Done" },
      { id: "closed", label: "Closed" },
    ],
  },
  {
    id: "priority",
    name: "Priority",
    type: "select",
    options: [
      { id: "low", label: "Low" },
      { id: "normal", label: "Normal" },
      { id: "high", label: "High" },
      { id: "urgent", label: "Urgent" },
    ],
  },
  { id: "assignee", name: "Assignee", type: "text" },
  { id: "description", name: "Description", type: "text" },
  { id: "comments", name: "Comments", type: "text" },
];

const MIGRATED_BOARD_VIEWS: Prisma.InputJsonValue = [
  { id: "board", name: "Board", type: "board", groupByFieldId: "status" },
  { id: "table", name: "Table", type: "table" },
];

function formatTicketComments(
  comments: ReadonlyArray<{
    body: string;
    createdAt: Date;
    authorBot: { name: string } | null;
    authorUser: { name: string } | null;
  }>,
): string {
  return comments
    .map((comment) => {
      const stamp = comment.createdAt.toISOString().slice(0, 16).replace("T", " ");
      const author = comment.authorBot?.name ?? comment.authorUser?.name ?? "User";
      return `[${stamp}] ${author}: ${comment.body}`;
    })
    .join("\n\n");
}

/**
 * Idempotently migrate every legacy Kanban board with at least one ticket into a Collection
 * with a default Board view grouped by status. Preserves ticket metadata, comments, timestamps,
 * and archive state, and uses the normal Prisma client so content encryption applies automatically.
 */
export async function migrateBoardsToCollections(
  prisma: PrismaClient,
): Promise<{ boardsMigrated: number; ticketsMigrated: number }> {
  const anyTicket = await prisma.ticket.findFirst({ select: { id: true } });
  if (!anyTicket) return { boardsMigrated: 0, ticketsMigrated: 0 };

  const boards = await prisma.board.findMany({
    where: { tickets: { some: {} } },
    include: {
      tickets: {
        orderBy: [{ number: "asc" }],
        include: {
          assigneeBot: { select: { name: true } },
          comments: {
            orderBy: [{ createdAt: "asc" }],
            include: {
              authorBot: { select: { name: true } },
              authorUser: { select: { name: true } },
            },
          },
        },
      },
    },
  });

  let boardsMigrated = 0;
  let ticketsMigrated = 0;

  for (const board of boards) {
    if (board.tickets.length === 0) continue;
    await loadSpaceContentKeys(prisma, board.spaceId);

    let collection = await prisma.collection.findFirst({
      where: {
        spaceId: board.spaceId,
        kind: MIGRATED_BOARD_COLLECTION_KIND,
        memberUserId: null,
      },
      select: { id: true },
    });

    if (!collection) {
      collection = await prisma.collection.create({
        data: {
          spaceId: board.spaceId,
          name: board.name.trim() || "Board",
          icon: "square-kanban",
          kind: MIGRATED_BOARD_COLLECTION_KIND,
          memberUserId: null,
          fields: MIGRATED_BOARD_FIELDS,
          views: MIGRATED_BOARD_VIEWS,
        },
        select: { id: true },
      });
      boardsMigrated += 1;
    }

    const existingKeys = new Set(
      (
        await prisma.collectionRecordKey.findMany({
          where: {
            spaceId: board.spaceId,
            collectionId: collection.id,
            kind: "source",
          },
          select: { value: true },
        })
      ).map((k) => k.value),
    );

    for (const ticket of board.tickets) {
      const sourceKey = `board_ticket:${ticket.id}`;
      if (existingKeys.has(sourceKey)) continue;

      const values: Record<string, unknown> = {
        ticket_id: `${board.ticketPrefix}-${ticket.number}`,
        title: ticket.title,
        status: ticket.status,
      };
      if (ticket.priority) values.priority = ticket.priority;
      if (ticket.assigneeBot?.name) values.assignee = ticket.assigneeBot.name;
      if (ticket.description) values.description = ticket.description;
      if (ticket.comments.length > 0) values.comments = formatTicketComments(ticket.comments);

      await prisma.$transaction(async (tx) => {
        const record = await tx.collectionRecord.create({
          data: {
            spaceId: board.spaceId,
            collectionId: collection.id,
            values: values as Prisma.InputJsonValue,
            createdByBotId: ticket.createdByBotId,
            createdByUserId: ticket.createdByUserId,
            archivedAt: ticket.archivedAt,
            createdAt: ticket.createdAt,
            updatedAt: ticket.updatedAt,
          },
          select: { id: true },
        });
        await tx.collectionRecordKey.create({
          data: {
            spaceId: board.spaceId,
            collectionId: collection.id,
            recordId: record.id,
            kind: "source",
            value: sourceKey,
          },
        });
      });
      ticketsMigrated += 1;
    }
  }

  return { boardsMigrated, ticketsMigrated };
}
