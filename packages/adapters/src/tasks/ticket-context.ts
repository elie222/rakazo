import { parseTicketRef } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  coerceTicketStatus,
  listTicketFields,
  ticketFieldEntries,
  toTicketFieldDto,
} from "@rakazo/db";
import type { TicketContextEntry } from "./ticket-context.prompt.js";
import { renderTicketContext } from "./ticket-context.prompt.js";
import { ticketValuesByName } from "./ticket-field-names.js";

/** Cheap pre-check so runs without a ref-like token never touch the database. */
const TICKET_REF_HINT = /\b[A-Za-z][A-Za-z0-9]*-[1-9][0-9]*\b/;

export function extractTicketRefs(text: string, prefix: string): string[] {
  const normalizedPrefix = prefix.trim().toUpperCase();
  if (!normalizedPrefix) return [];
  const escaped = normalizedPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(?<![A-Za-z0-9])${escaped}-([1-9][0-9]*)(?![0-9])`, "gi");
  const seen = new Set<string>();
  const refs: string[] = [];
  for (const match of text.matchAll(pattern)) {
    const number = match[1];
    if (!number) continue;
    const ref = `${normalizedPrefix}-${number}`;
    if (seen.has(ref)) continue;
    seen.add(ref);
    refs.push(ref);
  }
  return refs;
}

export async function loadAgentTicketContext(
  deps: { prisma: PrismaClient },
  input: { spaceId: string; text: string },
  maxBytes?: number,
): Promise<string | undefined> {
  if (!TICKET_REF_HINT.test(input.text)) return undefined;

  const board = await deps.prisma.board.findUnique({ where: { spaceId: input.spaceId } });
  if (!board) return undefined;

  const refs = extractTicketRefs(input.text, board.ticketPrefix);
  if (refs.length === 0) return undefined;

  const wanted = refs.flatMap((ref) => {
    const parsed = parseTicketRef(ref, board.ticketPrefix);
    return parsed ? [{ ref, number: parsed.number }] : [];
  });
  if (wanted.length === 0) return undefined;

  const rows = await deps.prisma.ticket.findMany({
    where: {
      spaceId: input.spaceId,
      boardId: board.id,
      number: { in: wanted.map((item) => item.number) },
    },
    include: { fieldValues: true },
  });
  if (rows.length === 0) return undefined;

  const comments = await deps.prisma.ticketComment.findMany({
    where: { spaceId: input.spaceId, ticketId: { in: rows.map((row) => row.id) } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const lastCommentByTicket = new Map<string, string>();
  for (const comment of comments) lastCommentByTicket.set(comment.ticketId, comment.body);

  const assigneeBotIds = [
    ...new Set(
      rows.map((row) => row.assigneeBotId).filter((botId): botId is string => Boolean(botId)),
    ),
  ];
  const bots = assigneeBotIds.length
    ? await deps.prisma.bot.findMany({
        where: { id: { in: assigneeBotIds } },
        select: { id: true, name: true },
      })
    : [];
  const botNameById = new Map(bots.map((bot) => [bot.id, bot.name]));
  const rowByNumber = new Map(rows.map((row) => [row.number, row]));
  const boardFields = rows.some((row) => row.fieldValues.length)
    ? (await listTicketFields(deps.prisma, board.id)).map(toTicketFieldDto)
    : [];

  const entries: TicketContextEntry[] = [];
  for (const item of wanted) {
    const row = rowByNumber.get(item.number);
    if (!row) continue;
    entries.push({
      ref: item.ref,
      title: row.title,
      status: coerceTicketStatus(row.status),
      archived: Boolean(row.archivedAt),
      assignee: row.assigneeBotId ? (botNameById.get(row.assigneeBotId) ?? null) : null,
      lastComment: lastCommentByTicket.get(row.id)?.trim() || null,
      fields: ticketValuesByName(
        boardFields,
        Object.fromEntries(ticketFieldEntries(row.fieldValues).map((e) => [e.fieldId, e.value])),
      ),
    });
  }
  return renderTicketContext(entries, maxBytes);
}
