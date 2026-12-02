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
  IsolationError,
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
/**
 * The tickets a reader may see: a person sees those of bots they can see, and a bot only those
 * everyone who uses it can see, so a ticket never reaches a chat outside its assignee's audience.
 */
async function readableBy(
  prisma: Pick<PrismaClient, "bot" | "spaceMember" | "thread" | "chatGroupMember">,
  input: { userId?: string; botId?: string; threadId?: string },
): Promise<Prisma.TicketWhereInput> {
  if (!input.botId) return ticketVisibleWhere(input.userId ?? "");
  const speakers = input.threadId
    ? await chatSpeakers(prisma, input.botId, input.threadId)
    : [input.botId];
  const audiences = await Promise.all(
    speakers.map((speaker) => sameAudienceWhere(prisma, speaker)),
  );
  return botReadableTicketsWhere(
    input.botId,
    audiences.length === 1 ? audiences[0] : { AND: audiences },
  );
}

const BOT_TICKET_REFUSAL =
  "That ticket isn't shared with the same people as you, so you can't change it, comment on it or give it to that bot.";
const WIDENING_REFUSAL =
  "This ticket's comments are limited to the people who see its bot. Give it to a bot those same people see, or start a new ticket.";

/**
 * Why a write would move a ticket outside its people, or null. A bot writes only to tickets shared
 * with exactly its own people, before and after. A person may move a ticket to a bot seen by the
 * same people or fewer, never more, because its comments go with it. `current` is undefined for a
 * new ticket and `next` undefined when the assignee stays; holding both bot rows keeps a sharing
 * change from slipping in before the write commits.
 */
async function ticketWriteRefusal(
  tx: Prisma.TransactionClient,
  input: { botId?: string; threadId?: string },
  current: string | null | undefined,
  next: string | null | undefined,
): Promise<string | null> {
  if (input.botId && input.threadId) {
    const source = await tx.thread.findUnique({
      where: { id: input.threadId },
      select: { groupId: true, spaceId: true },
    });
    if (source?.groupId) {
      try {
        // Hold the source group while reading its speakers, so a member change cannot add a
        // bot after this check and before the ticket write commits.
        await lockSpaceGroup(tx, { spaceId: source.spaceId }, source.groupId);
      } catch (error) {
        if (error instanceof IsolationError) return BOT_TICKET_REFUSAL;
        throw error;
      }
    }
  }
  const speakers = input.botId
    ? input.threadId
      ? await chatSpeakers(tx, input.botId, input.threadId)
      : [input.botId]
    : [];
  const held = [...new Set([...speakers, current, next].filter((id): id is string => Boolean(id)))];
  for (const id of held.sort()) await tx.$queryRaw`SELECT id FROM bots WHERE id = ${id} FOR SHARE`;
  if (input.botId) {
    for (const assignee of [current, next]) {
      if (assignee === undefined) continue;
      // The ticket must be visible to exactly the people who can see every bot in this chat.
      if (assignee) {
        if (!(await sameAudience(tx, speakers, assignee))) return BOT_TICKET_REFUSAL;
      } else if (
        await tx.bot.findFirst({
          where: { id: { in: speakers }, access: "selected" },
          select: { id: true },
        })
      ) {
        return BOT_TICKET_REFUSAL;
      }
    }
    return null;
  }
  if (!current || next === undefined || next === current) return null;
  const widens = next
    ? !(await audienceCovered(tx, next, current))
    : (await tx.bot.findFirst({ where: { id: current }, select: { access: true } }))?.access ===
      "selected";
  return widens ? WIDENING_REFUSAL : null;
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
  };
}

export async function listBoardTickets(
  deps: TicketToolDeps,
  input: {
    spaceId: string;
    botId?: string;
    threadId?: string;
    status?: string;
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
  const rows = await deps.prisma.ticket.findMany({
    where: {
      spaceId: input.spaceId,
      boardId: board.id,
      AND: [await readableBy(deps.prisma, input)],
      // Closed tickets are history; they only show up when asked for by status.
      ...(status ? { status } : { status: { not: "closed" } }),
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
  const readable = await readableBy(deps.prisma, input);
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
    /** The chat the bot is speaking in; its other speakers bound where the ticket may go. */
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
  if (!(await ownBotInSpace(deps, input, data.assigneeBotId))) return { error: "Unknown bot." };
  const board = await ensureBoard(deps.prisma, input.spaceId);
  const row = await deps.prisma.$transaction(async (tx) => {
    const refusal = await ticketWriteRefusal(tx, input, undefined, data.assigneeBotId);
    if (refusal) return { refusal };
    const number = await allocateTicketNumber(tx, board.id);
    return tx.ticket.create({
      data: {
        boardId: board.id,
        spaceId: input.spaceId,
        number,
        title: data.title,
        description: data.description ?? null,
        priority: data.priority,
        assigneeBotId: data.assigneeBotId,
        createdByBotId: input.botId ?? null,
        createdByBotIdSnapshot: input.botId ?? null,
        createdByUserId: input.userId,
      },
    });
  });
  if ("refusal" in row) return { error: row.refusal };
  await deps.onTicketChange?.({
    spaceId: input.spaceId,
    boardId: board.id,
    ticketId: row.id,
    assigneeBotId: row.assigneeBotId,
    wakeAssignee: row.assigneeBotId !== input.botId,
  });
  return { ticket: toTicketDto(row, board.ticketPrefix) };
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
    ownerBotId?: string;
  },
) {
  const parsed = UpdateTicketInput.safeParse({ ...input, assigneeBotId: input.ownerBotId });
  if (!parsed.success) return { error: ticketInputError(parsed.error) };
  const data = parsed.data;
  if (data.assigneeBotId && !(await ownBotInSpace(deps, input, data.assigneeBotId)))
    return { error: "Unknown bot." };
  const board = await ensureBoard(deps.prisma, input.spaceId);
  const result = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM tickets WHERE id = ${data.id} AND "spaceId" = ${input.spaceId} FOR UPDATE`;
    const current = await tx.ticket.findFirst({
      where: {
        id: data.id,
        spaceId: input.spaceId,
        boardId: board.id,
        ...(await readableBy(tx, input)),
      },
    });
    if (!current) return null;
    const refusal = await ticketWriteRefusal(tx, input, current.assigneeBotId, data.assigneeBotId);
    if (refusal) return { refusal };
    const row = await tx.ticket.update({
      where: { id: current.id },
      data: {
        ...(data.title !== undefined ? { title: data.title } : {}),
        ...(data.description !== undefined ? { description: data.description } : {}),
        ...(data.priority !== undefined ? { priority: data.priority ?? "normal" } : {}),
        ...(data.assigneeBotId !== undefined ? { assigneeBotId: data.assigneeBotId } : {}),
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
    return {
      row,
      reassigned: data.assigneeBotId !== undefined && data.assigneeBotId !== current.assigneeBotId,
    };
  });
  if (!result) return { error: "Ticket not found." };
  if ("refusal" in result) return { error: result.refusal };
  await deps.onTicketChange?.({
    spaceId: input.spaceId,
    boardId: board.id,
    ticketId: result.row.id,
    assigneeBotId: result.row.assigneeBotId,
    wakeAssignee: result.reassigned && result.row.assigneeBotId !== input.botId,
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
  const result = await deps.prisma.$transaction(async (tx) => {
    // Re-read under the ticket lock: a concurrent reassignment must not put this comment on a
    // ticket whose new audience did not see the chat it came from.
    await tx.$queryRaw`SELECT id FROM tickets WHERE id = ${parsed.data.ticketId} AND "spaceId" = ${input.spaceId} FOR UPDATE`;
    const current = await tx.ticket.findFirst({
      where: {
        id: parsed.data.ticketId,
        spaceId: input.spaceId,
        boardId: board.id,
        ...(await readableBy(tx, input)),
      },
    });
    if (!current) return null;
    const refusal = await ticketWriteRefusal(tx, input, current.assigneeBotId, undefined);
    if (refusal) return { refusal };
    const comment = await tx.ticketComment.create({
      include: { authorBot: { select: { name: true } }, authorUser: { select: { name: true } } },
      data: {
        ticketId: current.id,
        spaceId: input.spaceId,
        authorBotId: input.botId ?? null,
        authorBotIdSnapshot: input.botId ?? null,
        authorUserId: input.userId ?? null,
        body: parsed.data.body,
      },
    });
    await tx.ticket.update({ where: { id: current.id }, data: { updatedAt: new Date() } });
    return { comment, assigneeBotId: current.assigneeBotId };
  });
  if (!result) return { error: "Ticket not found." };
  if ("refusal" in result) return { error: result.refusal };
  await deps.onTicketChange?.({
    spaceId: input.spaceId,
    boardId: board.id,
    ticketId: parsed.data.ticketId,
    assigneeBotId: result.assigneeBotId,
    wakeAssignee: false,
  });
  return { comment: toTicketCommentDto(result.comment) };
}
