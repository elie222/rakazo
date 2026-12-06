import type {
  Board,
  Ticket,
  TicketComment,
  TicketField,
  TicketFieldType,
  TicketFieldValue,
  TicketPriority,
  TicketStatus,
} from "@rakazo/contracts";
import {
  parseTicketRef,
  TicketFieldTypeSchema,
  TicketPrioritySchema,
  TicketStatusSchema,
  ticketRef,
} from "@rakazo/contracts";
import type {
  Board as BoardRow,
  Prisma,
  PrismaClient,
  TicketComment as TicketCommentRow,
  TicketField as TicketFieldRow,
  TicketFieldValue as TicketFieldValueRow,
  Ticket as TicketRow,
} from "../database/client.js";

export type TicketWithValues = TicketRow & { fieldValues: TicketFieldValueRow[] };

/** skipDuplicates tolerates concurrent first opens without aborting their transactions. */
export async function ensureBoard(prisma: PrismaClient, spaceId: string): Promise<BoardRow> {
  const existing = await prisma.board.findUnique({ where: { spaceId } });
  if (existing) return existing;
  const space = await prisma.space.findUnique({
    where: { id: spaceId },
    select: { name: true },
  });
  const name = space?.name.trim() || "Board";
  await prisma.board.createMany({ data: [{ spaceId, name }], skipDuplicates: true });
  return prisma.board.findUniqueOrThrow({ where: { spaceId } });
}

export async function listBoards(prisma: PrismaClient, spaceId: string): Promise<BoardRow[]> {
  return prisma.board.findMany({
    where: { spaceId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
}

/**
 * The board's counter is incremented in the same transaction as the insert, so
 * concurrent creates get distinct ascending numbers.
 */
export async function allocateTicketNumber(
  tx: Pick<Prisma.TransactionClient, "board">,
  boardId: string,
): Promise<number> {
  const incremented = await tx.board.update({
    where: { id: boardId },
    data: { nextNumber: { increment: 1 } },
    select: { nextNumber: true },
  });
  return incremented.nextNumber - 1;
}

export async function findTicket(
  prisma: PrismaClient,
  spaceId: string,
  board: { id: string; ticketPrefix: string },
  input: { id?: string; ref?: string },
): Promise<TicketWithValues | null> {
  const include = { fieldValues: true } as const;
  if (input.id) {
    return prisma.ticket.findFirst({
      where: { id: input.id, spaceId, boardId: board.id },
      include,
    });
  }
  const parsed = input.ref ? parseTicketRef(input.ref, board.ticketPrefix) : null;
  if (!parsed) return null;
  return prisma.ticket.findFirst({
    where: { number: parsed.number, spaceId, boardId: board.id },
    include,
  });
}

export function toBoardDto(row: BoardRow): Board {
  return {
    id: row.id,
    spaceId: row.spaceId,
    name: row.name,
    ticketPrefix: row.ticketPrefix,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Unknown or legacy status strings fall back to `todo`, so an old row still renders. */
export function coerceTicketStatus(value: string): TicketStatus {
  const parsed = TicketStatusSchema.safeParse(value);
  return parsed.success ? parsed.data : "todo";
}

/** Legacy free-text priorities fall back to `normal` so old rows keep rendering. */
function coerceTicketPriority(value: string | null | undefined): TicketPriority {
  const parsed = TicketPrioritySchema.safeParse(typeof value === "string" ? value.trim() : value);
  return parsed.success ? parsed.data : "normal";
}

/** A field's creation order, which is the order a board shows them in. */
export async function listTicketFields(
  prisma: Pick<PrismaClient, "ticketField">,
  boardId: string,
): Promise<TicketFieldRow[]> {
  return prisma.ticketField.findMany({
    where: { boardId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
}

export function toTicketFieldDto(row: TicketFieldRow): TicketField {
  return {
    id: row.id,
    boardId: row.boardId,
    name: row.name,
    type: coerceTicketFieldType(row.type),
    required: row.required,
    choices: row.choices,
  };
}

/** The column that holds a value of this type; the other two stay null. */
export function ticketFieldValueColumns(type: TicketFieldType, value: TicketFieldValue) {
  return {
    textValue: type === "text" ? String(value) : null,
    numberValue: type === "number" ? Number(value) : null,
    dateValue: type === "date" ? new Date(`${value}T00:00:00.000Z`) : null,
  };
}

function toTicketFieldValue(
  row: Pick<TicketFieldValueRow, "textValue" | "numberValue" | "dateValue">,
): TicketFieldValue | undefined {
  return row.textValue ?? row.numberValue ?? row.dateValue?.toISOString().slice(0, 10) ?? undefined;
}

/** The values a ticket has, leaving out any row that holds none. */
export function ticketFieldEntries(
  values: TicketWithValues["fieldValues"],
): Array<{ fieldId: string; value: TicketFieldValue }> {
  return values.flatMap(({ fieldId, ...stored }) => {
    const value = toTicketFieldValue(stored);
    return value === undefined ? [] : [{ fieldId, value }];
  });
}

function coerceTicketFieldType(value: string): TicketFieldType {
  const parsed = TicketFieldTypeSchema.safeParse(value);
  return parsed.success ? parsed.data : "text";
}

export function toTicketDto(row: TicketWithValues, ticketPrefix: string): Ticket {
  return {
    id: row.id,
    boardId: row.boardId,
    spaceId: row.spaceId,
    number: row.number,
    ref: ticketRef(ticketPrefix, row.number),
    title: row.title,
    description: row.description,
    status: coerceTicketStatus(row.status),
    priority: coerceTicketPriority(row.priority),
    assigneeBotId: row.assigneeBotId,
    createdByBotId: row.createdByBotId,
    createdByUserId: row.createdByUserId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    fields: Object.fromEntries(
      ticketFieldEntries(row.fieldValues).map(({ fieldId, value }) => [fieldId, value]),
    ),
  };
}

export async function listTicketComments(
  prisma: Pick<PrismaClient, "ticketComment">,
  spaceId: string,
  ticketId: string,
) {
  return prisma.ticketComment.findMany({
    where: { ticketId, spaceId },
    include: { authorBot: { select: { name: true } }, authorUser: { select: { name: true } } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
}

export function toTicketCommentDto(
  row: TicketCommentRow & {
    authorBot: { name: string } | null;
    authorUser: { name: string } | null;
  },
): TicketComment {
  return {
    id: row.id,
    ticketId: row.ticketId,
    body: row.body,
    authorBotId: row.authorBotId,
    authorUserId: row.authorUserId,
    authorName: row.authorBot?.name ?? row.authorUser?.name ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
