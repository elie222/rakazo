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

type LegacyBoardRow = {
  id: string;
  spaceId: string;
  name: string;
  ticketPrefix: string;
};

type LegacyTicketRow = {
  id: string;
  boardId: string;
  spaceId: string;
  number: number;
  title: string;
  description: string | null;
  status: string;
  priority: string | null;
  assigneeName: string | null;
  createdByBotId: string | null;
  createdByUserId: string | null;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

type LegacyCommentRow = {
  ticketId: string;
  body: string;
  createdAt: Date;
  authorBotName: string | null;
  authorUserName: string | null;
};

function formatTicketComments(comments: readonly LegacyCommentRow[]): string {
  return comments
    .map((comment) => {
      const stamp = comment.createdAt.toISOString().slice(0, 16).replace("T", " ");
      const author = comment.authorBotName ?? comment.authorUserName ?? "User";
      return `[${stamp}] ${author}: ${comment.body}`;
    })
    .join("\n\n");
}

/**
 * Idempotently migrate every legacy Kanban board with at least one ticket into a Collection
 * with a default Board view grouped by status. Uses raw SQL for legacy tables so it continues
 * to migrate self-hosters cleanly even after Prisma models are removed and before the deferred
 * drop migration runs. Writes through Prisma so content encryption applies automatically.
 */
export async function migrateBoardsToCollections(
  prisma: PrismaClient,
): Promise<{ boardsMigrated: number; ticketsMigrated: number }> {
  const [tableCheck] = await prisma.$queryRaw<Array<{ exists: boolean }>>`
    SELECT (
      to_regclass('public.boards') IS NOT NULL
      AND to_regclass('public.tickets') IS NOT NULL
      AND to_regclass('public.collections') IS NOT NULL
      AND to_regclass('public.collection_records') IS NOT NULL
    ) AS "exists"
  `;
  if (!tableCheck?.exists) return { boardsMigrated: 0, ticketsMigrated: 0 };

  const [anyTicket] = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "tickets" LIMIT 1
  `;
  if (!anyTicket) return { boardsMigrated: 0, ticketsMigrated: 0 };

  const boards = await prisma.$queryRaw<LegacyBoardRow[]>`
    SELECT b."id", b."spaceId", b."name", b."ticketPrefix"
    FROM "boards" b
    WHERE EXISTS (SELECT 1 FROM "tickets" t WHERE t."boardId" = b."id")
  `;

  let boardsMigrated = 0;
  let ticketsMigrated = 0;

  for (const board of boards) {
    const tickets = await prisma.$queryRaw<LegacyTicketRow[]>`
      SELECT
        t."id",
        t."boardId",
        t."spaceId",
        t."number",
        t."title",
        t."description",
        t."status",
        t."priority",
        ab."name" AS "assigneeName",
        t."createdByBotId",
        t."createdByUserId",
        t."archivedAt",
        t."createdAt",
        t."updatedAt"
      FROM "tickets" t
      LEFT JOIN "bots" ab ON ab."id" = t."assigneeBotId"
      WHERE t."boardId" = ${board.id}
      ORDER BY t."number" ASC
    `;
    if (tickets.length === 0) continue;

    await loadSpaceContentKeys(prisma, board.spaceId);

    const commentsByTicket = new Map<string, LegacyCommentRow[]>();
    const comments = await prisma.$queryRaw<LegacyCommentRow[]>`
      SELECT
        tc."ticketId",
        tc."body",
        tc."createdAt",
        ab."name" AS "authorBotName",
        au."name" AS "authorUserName"
      FROM "ticket_comments" tc
      JOIN "tickets" t ON t."id" = tc."ticketId"
      LEFT JOIN "bots" ab ON ab."id" = tc."authorBotId"
      LEFT JOIN "user" au ON au."id" = tc."authorUserId"
      WHERE t."boardId" = ${board.id}
      ORDER BY tc."createdAt" ASC
    `;
    for (const comment of comments) {
      const list = commentsByTicket.get(comment.ticketId);
      if (list) list.push(comment);
      else commentsByTicket.set(comment.ticketId, [comment]);
    }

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

    for (const ticket of tickets) {
      const sourceKey = `board_ticket:${ticket.id}`;
      if (existingKeys.has(sourceKey)) continue;

      const values: Record<string, unknown> = {
        ticket_id: `${board.ticketPrefix}-${ticket.number}`,
        title: ticket.title,
        status: ticket.status,
      };
      if (ticket.priority) values.priority = ticket.priority;
      if (ticket.assigneeName) values.assignee = ticket.assigneeName;
      if (ticket.description) values.description = ticket.description;
      const ticketComments = commentsByTicket.get(ticket.id);
      if (ticketComments && ticketComments.length > 0) {
        values.comments = formatTicketComments(ticketComments);
      }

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
