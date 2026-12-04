import type { TicketStatus } from "@rakazo/contracts";
import {
  CommentTicketInput,
  CreateTicketInput,
  isTicketCompletedStatus,
  TICKET_TITLE_MAX_LENGTH,
  TicketStatusSchema,
  UpdateTicketInput,
} from "@rakazo/contracts";
import { sliceWellFormed } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  allocateTicketNumber,
  audienceCovered,
  botReadableTicketsWhere,
  ensureBoard,
  findTicket,
  listTicketComments,
  lockSpaceGroup,
  sameAudience,
  sameAudienceWhere,
  ticketVisibleWhere,
  toTicketCommentDto,
  toTicketDto,
} from "@rakazo/db";
import { chatSpeakers } from "../messaging/chat-speakers.js";
import { TOOL_RESULT_TEXT_LIMIT } from "../runtime/pi/pi-runtime-limits.js";
import type { TicketChangeNotifier } from "./ticket-changes.js";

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
const TICKET_AUDIENCE_REFUSAL =
  "That bot isn't shared with the same people as this chat, so this ticket can't move there.";

async function readableTickets(
  prisma: PrismaClient,
  botId: string | undefined,
  threadId: string | undefined,
): Promise<Prisma.TicketWhereInput | undefined> {
  if (!botId) return undefined;
  const speakers = threadId ? await chatSpeakers(prisma, botId, threadId) : [botId];
  const audiences = await Promise.all(
    speakers.map((speaker) => sameAudienceWhere(prisma, speaker)),
  );
  return botReadableTicketsWhere(
    botId,
    audiences.length === 1 ? audiences[0]! : { AND: audiences },
  );
}

async function lockTicketBots(
  tx: Prisma.TransactionClient,
  spaceId: string,
  botId: string | undefined,
  threadId: string | undefined,
  otherBotIds: Array<string | null | undefined>,
): Promise<string[]> {
  if (threadId) {
    const thread = await tx.thread.findUnique({
      where: { id: threadId },
      select: { groupId: true },
    });
    if (thread?.groupId) await lockSpaceGroup(tx, { spaceId }, thread.groupId);
  }
  const speakers = botId ? (threadId ? await chatSpeakers(tx, botId, threadId) : [botId]) : [];
  const botIds = [
    ...new Set([...speakers, ...otherBotIds.filter((id): id is string => Boolean(id))]),
  ].sort();
  for (const id of botIds) {
    await tx.$queryRaw`SELECT id FROM "bots" WHERE id = ${id} FOR NO KEY UPDATE`;
  }
  return speakers;
}

/**
 * Checks that a bot write respects ticket sharing:
 * - reading/commenting/editing an existing ticket requires every speaker in this chat to match the
 *   current assignee's audience (or an unassigned ticket only when all speakers are Space-wide);
 * - assigning/handing over requires the target bot to have the same audience as the chat, and
 *   moving an existing ticket cannot widen it to people outside its current assignee.
 */
async function ticketWriteRefusal(
  tx: Prisma.TransactionClient,
  speakers: string[],
  currentAssignee: string | null | undefined,
  nextAssignee: string | null | undefined,
): Promise<string | null> {
  if (!speakers.length) return null;
  if (currentAssignee !== undefined) {
    if (currentAssignee) {
      if (!(await sameAudience(tx, speakers, currentAssignee))) return TICKET_AUDIENCE_REFUSAL;
    } else {
      const selected = await tx.bot.findFirst({
        where: { id: { in: speakers }, access: "selected" },
        select: { id: true },
      });
      if (selected) return TICKET_AUDIENCE_REFUSAL;
    }
  }
  if (nextAssignee !== undefined) {
    if (nextAssignee) {
      if (!(await sameAudience(tx, speakers, nextAssignee))) return TICKET_AUDIENCE_REFUSAL;
      if (currentAssignee && currentAssignee !== nextAssignee) {
        if (!(await audienceCovered(tx, nextAssignee, currentAssignee)))
          return TICKET_AUDIENCE_REFUSAL;
      }
    } else if (currentAssignee) {
      const selected = await tx.bot.findFirst({
        where: { id: currentAssignee, access: "selected" },
        select: { id: true },
      });
      if (selected) return TICKET_AUDIENCE_REFUSAL;
    }
  }
  return null;
}

async function ownBotInSpace(
  prisma: Pick<PrismaClient, "bot">,
  input: { spaceId: string; userId: string },
  botId: string,
) {
  return Boolean(
    await prisma.bot.findFirst({
      where: {
        id: botId,
        spaceId: input.spaceId,
        userId: input.userId,
        archivedAt: null,
      },
      select: { id: true },
    }),
  );
}
const LIST_TICKETS_LIMIT = 50;
const LIST_DESCRIPTION_CHARS = 200;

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
  useIdRef = false,
) {
  const dto = toTicketDto(row, ticketPrefix);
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
  };
}

export async function listBoardTickets(
  deps: TicketToolDeps,
  input: {
    spaceId: string;
    botId?: string;
    threadId?: string;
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
  const readable = await readableTickets(deps.prisma, input.botId, input.threadId);
  const andFilters: Prisma.TicketWhereInput[] = [];
  if (readable) andFilters.push(readable);
  if (pageCursor) {
    andFilters.push({
      OR: [
        { createdAt: { lt: pageCursor.createdAt } },
        { createdAt: pageCursor.createdAt, id: { lt: pageCursor.id } },
      ],
    });
  }
  const rows = await deps.prisma.ticket.findMany({
    where: {
      spaceId: input.spaceId,
      boardId: board.id,
      archivedAt: input.archived ? { not: null } : null,
      // Closed tickets are history, so omit them from the default board listing.
      ...(status ? { status } : input.archived ? {} : { status: { not: "closed" } }),
      ...(input.assigneeBotId ? { assigneeBotId: input.assigneeBotId } : {}),
      ...(andFilters.length ? { AND: andFilters } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: LIST_TICKETS_LIMIT + 1,
  });
  const tickets: ReturnType<typeof toTicketListItem>[] = [];
  let serializedTicketsLength = 0;
  let nextCursor: string | undefined;
  let useIdRef = false;
  const pageLimit = Math.min(rows.length, LIST_TICKETS_LIMIT);
  for (let index = 0; index < pageLimit; index += 1) {
    const row = rows[index]!;
    let item = toTicketListItem(row, board.ticketPrefix, useIdRef);
    let length = serializedTicketsLength + JSON.stringify(item).length + Number(tickets.length > 0);
    // Reserve space for nextCursor whenever another row remains after this one,
    // including when the result budget itself ends the page early.
    const cursorAfter = rows.length > index + 1 ? encodeTicketListCursor(row) : undefined;
    const envelopeLength = JSON.stringify(
      cursorAfter ? { tickets: [], nextCursor: cursorAfter } : { tickets: [] },
    ).length;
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
    tickets,
    ...(nextCursor ? { nextCursor } : {}),
  };
}

export async function getTicket(
  deps: TicketToolDeps,
  input: { spaceId: string; botId?: string; threadId?: string; ref: string },
) {
  const ref = input.ref.trim();
  if (!ref) return { error: "ref is required." };
  const board = await ensureBoard(deps.prisma, input.spaceId);
  const readable = await readableTickets(deps.prisma, input.botId, input.threadId);
  const row =
    (await findTicket(deps.prisma, input.spaceId, board, { ref }, readable)) ??
    (await findTicket(deps.prisma, input.spaceId, board, { id: ref }, readable));
  if (!row) return { error: `Ticket ${ref} not found.` };
  const comments = await listTicketComments(deps.prisma, input.spaceId, row.id);
  return {
    ticket: toTicketDto(row, board.ticketPrefix),
    comments: comments.map(toTicketCommentDto),
  };
}

export async function createTicket(
  deps: TicketToolDeps,
  input: {
    spaceId: string;
    botId?: string;
    threadId?: string;
    userId: string;
    title: string;
    description?: string;
    priority?: string;
    ownerBotId?: string;
  },
) {
  const parsed = CreateTicketInput.safeParse({
    ...input,
    assigneeBotId: input.ownerBotId ?? input.botId,
  });
  if (!parsed.success) return { error: ticketInputError(parsed.error) };
  const data = parsed.data;
  if (!(await ownBotInSpace(deps.prisma, input, data.assigneeBotId)))
    return { error: "Unknown bot." };
  const board = await ensureBoard(deps.prisma, input.spaceId);
  const created = await deps.prisma.$transaction(async (tx) => {
    const speakers = await lockTicketBots(tx, input.spaceId, input.botId, input.threadId, [
      data.assigneeBotId,
    ]);
    if (!(await ownBotInSpace(tx, input, data.assigneeBotId))) return { error: "Unknown bot." };
    const refusal = await ticketWriteRefusal(tx, speakers, undefined, data.assigneeBotId);
    if (refusal) return { error: refusal };
    const number = await allocateTicketNumber(tx, board.id);
    const row = await tx.ticket.create({
      data: {
        boardId: board.id,
        spaceId: input.spaceId,
        number,
        title: data.title,
        description: data.description ?? null,
        priority: data.priority,
        assigneeBotId: data.assigneeBotId,
        createdByBotId: input.botId ?? null,
        createdByUserId: input.userId,
      },
    });
    return { row };
  });
  if ("error" in created) return { error: created.error };
  await deps.onTicketChange?.({
    spaceId: input.spaceId,
    boardId: board.id,
    ticketId: created.row.id,
    assigneeBotId: created.row.assigneeBotId,
    wakeAssignee: created.row.assigneeBotId !== input.botId,
  });
  return { ticket: toTicketDto(created.row, board.ticketPrefix) };
}

export async function updateTicket(
  deps: TicketToolDeps,
  input: {
    spaceId: string;
    botId?: string;
    threadId?: string;
    userId: string;
    id: string;
    title?: string;
    description?: string | null;
    priority?: string | null;
    status?: string;
    archived?: boolean;
    ownerBotId?: string;
  },
) {
  const parsed = UpdateTicketInput.safeParse({ ...input, assigneeBotId: input.ownerBotId });
  if (!parsed.success) return { error: ticketInputError(parsed.error) };
  const data = parsed.data;
  if (data.assigneeBotId && !(await ownBotInSpace(deps.prisma, input, data.assigneeBotId)))
    return { error: "Unknown bot." };
  const board = await ensureBoard(deps.prisma, input.spaceId);
  const result = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM tickets WHERE id = ${data.id} AND "spaceId" = ${input.spaceId} FOR UPDATE`;
    const current = await tx.ticket.findFirst({
      where: {
        id: data.id,
        spaceId: input.spaceId,
        boardId: board.id,
        ...(!input.botId ? ticketVisibleWhere(input.userId) : {}),
      },
    });
    if (!current) return { error: "Ticket not found." };
    const speakers = await lockTicketBots(tx, input.spaceId, input.botId, input.threadId, [
      current.assigneeBotId,
      data.assigneeBotId,
    ]);
    if (data.assigneeBotId && !(await ownBotInSpace(tx, input, data.assigneeBotId)))
      return { error: "Unknown bot." };
    const refusal = await ticketWriteRefusal(
      tx,
      speakers,
      current.assigneeBotId,
      data.assigneeBotId,
    );
    if (refusal) return { error: refusal };
    const row = await tx.ticket.update({
      where: { id: current.id },
      data: {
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
    });
    const reassigned = row.assigneeBotId !== current.assigneeBotId;
    const restored = current.archivedAt !== null && row.archivedAt === null;
    return {
      row,
      wakeAssignee:
        !row.archivedAt && (reassigned || restored) && row.assigneeBotId !== input.botId,
    };
  });
  if ("error" in result) return { error: result.error };
  await deps.onTicketChange?.({
    spaceId: input.spaceId,
    boardId: board.id,
    ticketId: result.row.id,
    assigneeBotId: result.row.assigneeBotId,
    wakeAssignee: result.wakeAssignee,
  });
  return { ticket: toTicketDto(result.row, board.ticketPrefix) };
}

export async function commentTicket(
  deps: TicketToolDeps,
  input: {
    spaceId: string;
    botId?: string;
    threadId?: string;
    userId?: string;
    id: string;
    body: string;
  },
) {
  const parsed = CommentTicketInput.safeParse({ ticketId: input.id, body: input.body });
  if (!parsed.success) return { error: ticketInputError(parsed.error) };
  const board = await ensureBoard(deps.prisma, input.spaceId);
  const created = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM tickets WHERE id = ${input.id} AND "spaceId" = ${input.spaceId} FOR UPDATE`;
    const ticket = await tx.ticket.findFirst({
      where: {
        id: input.id,
        spaceId: input.spaceId,
        boardId: board.id,
        ...(!input.botId && input.userId ? ticketVisibleWhere(input.userId) : {}),
      },
    });
    if (!ticket) return { error: "Ticket not found." };
    const speakers = await lockTicketBots(tx, input.spaceId, input.botId, input.threadId, [
      ticket.assigneeBotId,
    ]);
    const refusal = await ticketWriteRefusal(tx, speakers, ticket.assigneeBotId, undefined);
    if (refusal) return { error: refusal };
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
    return { comment, assigneeBotId: ticket.assigneeBotId, ticketId: ticket.id };
  });
  if ("error" in created) return { error: created.error };
  await deps.onTicketChange?.({
    spaceId: input.spaceId,
    boardId: board.id,
    ticketId: created.ticketId,
    assigneeBotId: created.assigneeBotId,
    wakeAssignee: false,
  });
  return { comment: toTicketCommentDto(created.comment) };
}
