import type { Ticket, TicketField, TicketFieldValue, TicketStatus } from "@rakazo/contracts";
import {
  CommentTicketInput,
  CreateTicketInput,
  isTicketCompletedStatus,
  parseTicketFieldValue,
  TICKET_TITLE_MAX_LENGTH,
  TicketStatusSchema,
  UpdateTicketInput,
} from "@rakazo/contracts";
import { sliceWellFormed } from "@rakazo/core";
import type { PrismaClient, TicketField as TicketFieldRow } from "@rakazo/db";
import {
  allocateTicketNumber,
  ensureBoard,
  findTicket,
  listTicketComments,
  listTicketFields,
  ticketFieldValueColumns,
  toTicketCommentDto,
  toTicketDto,
  toTicketFieldDto,
} from "@rakazo/db";
import { TOOL_RESULT_TEXT_LIMIT } from "../runtime/pi/pi-runtime-limits.js";
import type { TicketChangeNotifier } from "./ticket-changes.js";
import {
  describeTicketFields,
  ticketValuesById,
  ticketValuesByName,
} from "./ticket-field-names.js";

type TicketToolDeps = {
  prisma: PrismaClient;
  onTicketChange?: TicketChangeNotifier;
};

function ticketInputError(error: { issues: Array<{ path: PropertyKey[]; message: string }> }) {
  return error.issues
    .map(({ path, message }) => {
      const field =
        path[0] === "assigneeBotId" ? "ownerBotId" : path[0] === "ticketId" ? "id" : path.join(".");
      return field ? `${field}: ${message}` : message;
    })
    .join("; ");
}

/** Thrown inside a transaction so the numbering and every other write it made roll back. */
class TicketFieldInputError extends Error {}

/** Answers a rejected field value the way these tools answer any bad input. */
async function orFieldError<T>(work: Promise<T>): Promise<T | { error: string }> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof TicketFieldInputError) return { error: error.message };
    throw error;
  }
}

type FieldValueWrite = { fieldId: string } & ReturnType<typeof ticketFieldValueColumns>;

/**
 * Checks values against the board's fields as read under the board lock. A create supplies every
 * required field; an update changes only the listed ones, and null clears an optional one.
 */
function resolveFieldValues(
  fields: TicketFieldRow[],
  input: Record<string, TicketFieldValue | null>,
  creating: boolean,
): { set: FieldValueWrite[]; clear: string[] } {
  const byId = new Map(fields.map((field) => [field.id, toTicketFieldDto(field)]));
  const set: FieldValueWrite[] = [];
  const clear: string[] = [];
  for (const [fieldId, value] of Object.entries(input)) {
    const field = byId.get(fieldId);
    if (!field) throw new TicketFieldInputError("A field is no longer on this board.");
    if (value === null) {
      if (field.required)
        throw new TicketFieldInputError(`${field.name} is required and cannot be cleared.`);
      clear.push(fieldId);
      continue;
    }
    const parsed = parseTicketFieldValue(field, value);
    if ("error" in parsed) throw new TicketFieldInputError(parsed.error);
    set.push({ fieldId, ...ticketFieldValueColumns(field.type, parsed.value) });
  }
  if (creating) {
    const missing = [...byId.values()].filter((field) => field.required && !(field.id in input));
    if (missing.length)
      throw new TicketFieldInputError(
        `${missing.map((field) => field.name).join(", ")} ${missing.length === 1 ? "is" : "are"} required.`,
      );
  }
  return { set, clear };
}

const STATUS_ERROR = `status must be one of ${TicketStatusSchema.options.join(", ")}.`;
function coerceInputStatus(value: string) {
  const parsed = TicketStatusSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
/**
 * An assignee must be one of the acting user's own bots, as the HTTP API
 * requires through `repos.getBot`. Assigning wakes the bot, which runs as its
 * owner, so another member's bot in the same space is not a valid target.
 */
async function ownBotInSpace(
  deps: TicketToolDeps,
  input: { spaceId: string; userId: string },
  botId: string,
) {
  return Boolean(
    await deps.prisma.bot.findFirst({
      where: { id: botId, spaceId: input.spaceId, userId: input.userId, archivedAt: null },
      select: { id: true },
    }),
  );
}
const LIST_TICKETS_LIMIT = 50;
const LIST_DESCRIPTION_CHARS = 200;
const LIST_FIELD_VALUE_CHARS = 100;

/**
 * The page key is the ticket's `createdAt` with `id` as the tiebreaker, because
 * both never change. A key on `updatedAt` would move a ticket that is edited
 * while a bot pages the board: the ticket would end up above the saved cursor
 * and no later page could return it. A stable key keeps the scan complete.
 */
function encodeTicketListCursor(row: { createdAt: Date; id: string }): string {
  return Buffer.from(`${row.createdAt.toISOString()}|${row.id}`, "utf8").toString("base64url");
}

function decodeTicketListCursor(
  cursor: string,
): { createdAt: Date; id: string } | { error: string } {
  let raw: string;
  try {
    raw = Buffer.from(cursor, "base64url").toString("utf8");
  } catch {
    return { error: "cursor is invalid." };
  }
  const split = raw.indexOf("|");
  if (split <= 0) return { error: "cursor is invalid." };
  const createdAt = new Date(raw.slice(0, split));
  const id = raw.slice(split + 1);
  if (Number.isNaN(createdAt.getTime()) || !id) return { error: "cursor is invalid." };
  return { createdAt, id };
}

function truncateText(value: string, maxChars: number) {
  if (value.length <= maxChars) return value;
  return `${sliceWellFormed(value, maxChars - 1)}…`;
}

function truncateDescription(value: string | null | undefined) {
  if (!value) return value;
  return truncateText(value, LIST_DESCRIPTION_CHARS);
}

/**
 * A list is for scanning and updating tickets; board, space, and creator
 * metadata and full descriptions live in `ticket_get` so each page fits the
 * tool result limit.
 */
function toTicketListItem(
  row: Parameters<typeof toTicketDto>[0],
  ticketPrefix: string,
  fields: TicketField[],
  useIdRef = false,
) {
  const dto = toTicketDto(row, ticketPrefix);
  const values = Object.fromEntries(
    Object.entries(ticketValuesByName(fields, dto.fields)).map(([name, value]) => [
      name,
      typeof value === "string" ? truncateText(value, LIST_FIELD_VALUE_CHARS) : value,
    ]),
  );
  return {
    id: dto.id,
    ref: useIdRef ? dto.id : dto.ref,
    title: truncateText(dto.title, TICKET_TITLE_MAX_LENGTH),
    description: truncateDescription(dto.description),
    status: dto.status,
    priority: dto.priority,
    assigneeBotId: dto.assigneeBotId,
    updatedAt: dto.updatedAt,
    ...(dto.archivedAt ? { archivedAt: dto.archivedAt } : {}),
    ...(Object.keys(values).length ? { fields: values } : {}),
  };
}

async function loadBoardFields(deps: TicketToolDeps, boardId: string) {
  return (await listTicketFields(deps.prisma, boardId)).map(toTicketFieldDto);
}

export async function listBoardTickets(
  deps: TicketToolDeps,
  input: {
    spaceId: string;
    status?: string;
    archived?: boolean;
    assigneeBotId?: string;
    cursor?: string;
  },
) {
  let status: TicketStatus | undefined;
  if (input.status !== undefined) {
    status = coerceInputStatus(input.status);
    if (!status) return { error: STATUS_ERROR };
  }
  const cursor = input.cursor?.trim();
  let pageCursor: { createdAt: Date; id: string } | undefined;
  if (cursor) {
    const decoded = decodeTicketListCursor(cursor);
    if ("error" in decoded) return decoded;
    pageCursor = decoded;
  }
  const board = await ensureBoard(deps.prisma, input.spaceId);
  const fields = await loadBoardFields(deps, board.id);
  const boardFields = fields.length ? { boardFields: describeTicketFields(fields) } : {};
  const rows = await deps.prisma.ticket.findMany({
    where: {
      spaceId: input.spaceId,
      boardId: board.id,
      archivedAt: input.archived ? { not: null } : null,
      // Closed tickets are history, so omit them from the default board listing.
      ...(status ? { status } : input.archived ? {} : { status: { not: "closed" } }),
      ...(input.assigneeBotId ? { assigneeBotId: input.assigneeBotId } : {}),
      ...(pageCursor
        ? {
            OR: [
              { createdAt: { lt: pageCursor.createdAt } },
              { createdAt: pageCursor.createdAt, id: { lt: pageCursor.id } },
            ],
          }
        : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: LIST_TICKETS_LIMIT + 1,
    include: { fieldValues: true },
  });
  const tickets: ReturnType<typeof toTicketListItem>[] = [];
  let serializedTicketsLength = 0;
  let nextCursor: string | undefined;
  let useIdRef = false;
  const pageLimit = Math.min(rows.length, LIST_TICKETS_LIMIT);
  for (let index = 0; index < pageLimit; index += 1) {
    const row = rows[index]!;
    let item = toTicketListItem(row, board.ticketPrefix, fields, useIdRef);
    let length = serializedTicketsLength + JSON.stringify(item).length + Number(tickets.length > 0);
    // Reserve space for nextCursor whenever another row remains after this one,
    // including when the result budget itself ends the page early.
    const cursorAfter = rows.length > index + 1 ? encodeTicketListCursor(row) : undefined;
    const envelopeLength = JSON.stringify({
      ...boardFields,
      tickets: [],
      ...(cursorAfter ? { nextCursor: cursorAfter } : {}),
    }).length;
    if (length + envelopeLength > TOOL_RESULT_TEXT_LIMIT) {
      if (tickets.length > 0) break;
      // An imported board can store an unbounded ticketPrefix; fall back to id,
      // which ticket_get accepts, so even the first row stays within the budget.
      useIdRef = true;
      item = { ...item, ref: item.id };
      length = JSON.stringify(item).length;
    }
    tickets.push(item);
    serializedTicketsLength = length;
    nextCursor = cursorAfter;
  }
  return {
    ...boardFields,
    tickets,
    ...(nextCursor ? { nextCursor } : {}),
  };
}

export async function getTicket(deps: TicketToolDeps, input: { spaceId: string; ref: string }) {
  const ref = input.ref.trim();
  if (!ref) return { error: "ref is required." };
  const board = await ensureBoard(deps.prisma, input.spaceId);
  const row =
    (await findTicket(deps.prisma, input.spaceId, board, { ref })) ??
    (await findTicket(deps.prisma, input.spaceId, board, { id: ref }));
  if (!row) return { error: `Ticket ${ref} not found.` };
  const comments = await listTicketComments(deps.prisma, input.spaceId, row.id);
  const fields = await loadBoardFields(deps, board.id);
  const ticket = toTicketDto(row, board.ticketPrefix);
  return {
    ...(fields.length ? { boardFields: describeTicketFields(fields) } : {}),
    ticket: { ...ticket, fields: ticketValuesByName(fields, ticket.fields) },
    comments: comments.map(toTicketCommentDto),
  };
}

async function insertTicket(
  prisma: PrismaClient,
  boardId: string,
  spaceId: string,
  input: { botId?: string; userId: string },
  data: CreateTicketInput,
) {
  return prisma.$transaction(async (tx) => {
    // Numbering updates the board row, which serializes this create with any change to the
    // board's fields: the fields are read only after that lock is held.
    const number = await allocateTicketNumber(tx, boardId);
    const { set } = resolveFieldValues(
      await listTicketFields(tx, boardId),
      data.fields ?? {},
      true,
    );
    return tx.ticket.create({
      data: {
        boardId,
        spaceId,
        number,
        title: data.title,
        description: data.description ?? null,
        priority: data.priority,
        assigneeBotId: data.assigneeBotId,
        createdByBotId: input.botId ?? null,
        createdByUserId: input.userId,
        fieldValues: { createMany: { data: set.map((value) => ({ ...value, spaceId })) } },
      },
      include: { fieldValues: true },
    });
  });
}

export async function createTicket(
  deps: TicketToolDeps,
  input: {
    spaceId: string;
    botId?: string;
    userId: string;
    title: string;
    description?: string;
    priority?: string;
    ownerBotId?: string;
    fields?: Record<string, unknown>;
  },
) {
  const parsed = CreateTicketInput.safeParse({
    ...input,
    assigneeBotId: input.ownerBotId ?? input.botId,
  });
  if (!parsed.success) return { error: ticketInputError(parsed.error) };
  const data = parsed.data;
  if (!(await ownBotInSpace(deps, input, data.assigneeBotId))) return { error: "Unknown bot." };
  const board = await ensureBoard(deps.prisma, input.spaceId);
  const row = await orFieldError(insertTicket(deps.prisma, board.id, input.spaceId, input, data));
  if ("error" in row) return row;
  await deps.onTicketChange?.({
    spaceId: input.spaceId,
    boardId: board.id,
    ticketId: row.id,
    assigneeBotId: row.assigneeBotId,
    wakeAssignee: row.assigneeBotId !== input.botId,
  });
  return { ticket: toTicketDto(row, board.ticketPrefix) };
}

async function applyTicketUpdate(
  prisma: PrismaClient,
  boardId: string,
  spaceId: string,
  data: UpdateTicketInput,
  botId: string | undefined,
) {
  const fields = data.fields && Object.keys(data.fields).length ? data.fields : undefined;
  return prisma.$transaction(async (tx) => {
    // The board lock comes before the ticket lock, the order a field change takes them in.
    if (fields) await tx.$queryRaw`SELECT id FROM boards WHERE id = ${boardId} FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM tickets WHERE id = ${data.id} AND "spaceId" = ${spaceId} FOR UPDATE`;
    const current = await tx.ticket.findFirst({
      where: { id: data.id, spaceId, boardId },
    });
    if (!current) return null;
    if (fields) {
      const { set, clear } = resolveFieldValues(await listTicketFields(tx, boardId), fields, false);
      await tx.ticketFieldValue.deleteMany({
        where: { ticketId: current.id, fieldId: { in: [...clear, ...set.map((v) => v.fieldId)] } },
      });
      await tx.ticketFieldValue.createMany({
        data: set.map((value) => ({ ...value, ticketId: current.id, spaceId })),
      });
    }
    const row = await tx.ticket.update({
      where: { id: current.id },
      data: {
        // Values live in their own table, so a field-only edit names the time itself.
        ...(fields ? { updatedAt: new Date() } : {}),
        ...(data.title !== undefined ? { title: data.title } : {}),
        ...(data.description !== undefined ? { description: data.description } : {}),
        ...(data.priority !== undefined ? { priority: data.priority ?? "normal" } : {}),
        ...(data.assigneeBotId !== undefined ? { assigneeBotId: data.assigneeBotId } : {}),
        ...(data.archived !== undefined
          ? { archivedAt: data.archived ? (current.archivedAt ?? new Date()) : null }
          : {}),
        ...(data.status !== undefined
          ? {
              status: data.status,
              completedAt: isTicketCompletedStatus(data.status)
                ? (current.completedAt ?? new Date())
                : null,
            }
          : {}),
      },
      include: { fieldValues: true },
    });
    const reassigned = row.assigneeBotId !== current.assigneeBotId;
    const restored = current.archivedAt !== null && row.archivedAt === null;
    return {
      row,
      reassigned,
      wake: !row.archivedAt && (reassigned || restored) && row.assigneeBotId !== botId,
    };
  });
}

export async function updateTicket(
  deps: TicketToolDeps,
  input: {
    spaceId: string;
    botId?: string;
    userId: string;
    id: string;
    title?: string;
    description?: string | null;
    priority?: string | null;
    status?: string;
    archived?: boolean;
    ownerBotId?: string;
    fields?: Record<string, unknown>;
  },
) {
  const parsed = UpdateTicketInput.safeParse({ ...input, assigneeBotId: input.ownerBotId });
  if (!parsed.success) return { error: ticketInputError(parsed.error) };
  const data = parsed.data;
  if (data.assigneeBotId && !(await ownBotInSpace(deps, input, data.assigneeBotId)))
    return { error: "Unknown bot." };
  const board = await ensureBoard(deps.prisma, input.spaceId);
  const result = await orFieldError(
    applyTicketUpdate(deps.prisma, board.id, input.spaceId, data, input.botId),
  );
  if (result && "error" in result) return result;
  if (!result) return { error: "Ticket not found." };
  // A new assignee was checked above. A restore keeps the assignee, so it wakes
  // that bot only when it belongs to the acting user.
  const wakeAssignee =
    result.wake &&
    (result.reassigned ||
      (result.row.assigneeBotId !== null &&
        (await ownBotInSpace(deps, input, result.row.assigneeBotId))));
  await deps.onTicketChange?.({
    spaceId: input.spaceId,
    boardId: board.id,
    ticketId: result.row.id,
    assigneeBotId: result.row.assigneeBotId,
    wakeAssignee,
  });
  return { ticket: toTicketDto(result.row, board.ticketPrefix) };
}

/**
 * Models write and read custom field values by name. This translates a write to the ids the shared
 * create and update take, and the ticket they return back to names.
 */
async function writeByFieldName(
  deps: TicketToolDeps,
  spaceId: string,
  named: unknown,
  keepNull: boolean,
  write: (
    byId: Record<string, TicketFieldValue | null> | undefined,
  ) => Promise<{ ticket: Ticket } | { error: string }>,
) {
  const board = await ensureBoard(deps.prisma, spaceId);
  const fields = await loadBoardFields(deps, board.id);
  let byId: Record<string, TicketFieldValue | null> | undefined;
  if (named !== undefined) {
    const resolved = ticketValuesById(fields, named, keepNull);
    if ("error" in resolved) return resolved;
    byId = resolved.values;
  }
  const result = await write(byId);
  if ("error" in result) return result;
  return { ticket: { ...result.ticket, fields: ticketValuesByName(fields, result.ticket.fields) } };
}

export async function createTicketWithFieldNames(
  deps: TicketToolDeps,
  input: Omit<Parameters<typeof createTicket>[1], "fields"> & { fields?: unknown },
) {
  return writeByFieldName(deps, input.spaceId, input.fields, false, (fields) =>
    createTicket(deps, { ...input, fields }),
  );
}

export async function updateTicketWithFieldNames(
  deps: TicketToolDeps,
  input: Omit<Parameters<typeof updateTicket>[1], "fields"> & { fields?: unknown },
) {
  return writeByFieldName(deps, input.spaceId, input.fields, true, (fields) =>
    updateTicket(deps, { ...input, fields }),
  );
}

export async function commentTicket(
  deps: TicketToolDeps,
  input: {
    spaceId: string;
    botId?: string;
    userId?: string;
    id: string;
    body: string;
  },
) {
  const parsed = CommentTicketInput.safeParse({ ticketId: input.id, body: input.body });
  if (!parsed.success) return { error: ticketInputError(parsed.error) };
  const board = await ensureBoard(deps.prisma, input.spaceId);
  const ticket = await findTicket(deps.prisma, input.spaceId, board, { id: input.id });
  if (!ticket) return { error: "Ticket not found." };
  const row = await deps.prisma.$transaction(async (tx) => {
    const comment = await tx.ticketComment.create({
      include: { authorBot: { select: { name: true } }, authorUser: { select: { name: true } } },
      data: {
        ticketId: ticket.id,
        spaceId: input.spaceId,
        authorBotId: input.botId ?? null,
        authorUserId: input.userId ?? null,
        body: parsed.data.body,
      },
    });
    await tx.ticket.update({ where: { id: ticket.id }, data: { updatedAt: new Date() } });
    return comment;
  });
  await deps.onTicketChange?.({
    spaceId: input.spaceId,
    boardId: board.id,
    ticketId: ticket.id,
    assigneeBotId: ticket.assigneeBotId,
    wakeAssignee: false,
  });
  return { comment: toTicketCommentDto(row) };
}
