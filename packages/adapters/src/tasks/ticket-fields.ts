import type {
  CreateTicketFieldInput,
  RemoveTicketFieldInput,
  TicketField,
  TicketFieldType,
  TicketFieldValue,
  UpdateTicketFieldInput,
} from "@rakazo/contracts";
import { parseTicketFieldValue, TICKET_FIELDS_MAX } from "@rakazo/contracts";
import type { ClientErrorKind } from "@rakazo/core";
import { ClientError } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  ensureBoard,
  listTicketFields,
  ticketFieldValueColumns,
  toTicketFieldDto,
} from "@rakazo/db";
import type { TicketChangeNotifier } from "./ticket-changes.js";

type TicketFieldDeps = {
  prisma: PrismaClient;
  onTicketChange?: TicketChangeNotifier;
};

export class TicketFieldError extends ClientError {
  constructor(kind: ClientErrorKind, code: string, message: string) {
    super(kind, message, code);
    this.name = "TicketFieldError";
  }
}

const notFound = () =>
  new TicketFieldError("NOT_FOUND", "ticket_field.not_found", "Unknown field.");

/**
 * Every change to a board's fields starts by updating the board row. A ticket create takes the
 * same lock when it numbers the ticket and reads the fields afterwards, so a create either
 * commits before the change, which then sees the ticket, or waits for it and sees the new rules.
 * A ticket update that touches fields takes a share lock on the row for the same reason.
 */
async function lockBoard(tx: Prisma.TransactionClient, boardId: string) {
  await tx.board.update({ where: { id: boardId }, data: { updatedAt: new Date() } });
}

function checkDefaultValue(
  field: Pick<TicketField, "name" | "type" | "choices">,
  value: TicketFieldValue | undefined,
  lacking: number,
): TicketFieldValue {
  if (value === undefined)
    throw new TicketFieldError(
      "BAD_REQUEST",
      "ticket_field.default_required",
      `${lacking} ${lacking === 1 ? "ticket has" : "tickets have"} no value for ${field.name}. Provide a default value for them.`,
    );
  const parsed = parseTicketFieldValue(field, value);
  if ("error" in parsed)
    throw new TicketFieldError("BAD_REQUEST", "ticket_field.invalid_value", parsed.error);
  return parsed.value;
}

/** Gives every ticket of the board that has no value for the field the same one. */
async function backfill(
  tx: Prisma.TransactionClient,
  field: { id: string; type: TicketFieldType },
  boardId: string,
  value: TicketFieldValue,
) {
  const { textValue, numberValue, dateValue } = ticketFieldValueColumns(field.type, value);
  await tx.$executeRaw`
    INSERT INTO ticket_field_values ("ticketId", "fieldId", "spaceId", "textValue", "numberValue", "dateValue")
    SELECT t.id, ${field.id}, t."spaceId", ${textValue}::text, ${numberValue}::double precision, ${dateValue}::date
    FROM tickets t
    WHERE t."boardId" = ${boardId}
      AND NOT EXISTS (
        SELECT 1 FROM ticket_field_values v WHERE v."ticketId" = t.id AND v."fieldId" = ${field.id}
      )`;
}

async function ticketsLackingValue(tx: Prisma.TransactionClient, boardId: string, fieldId: string) {
  return tx.ticket.count({ where: { boardId, fieldValues: { none: { fieldId } } } });
}

async function rejectChoicesInUse(
  tx: Prisma.TransactionClient,
  fieldId: string,
  choices: string[],
) {
  if (!choices.length) return;
  const [used] = await tx.ticketFieldValue.groupBy({
    by: ["textValue"],
    where: { fieldId, textValue: { notIn: choices } },
    _count: { _all: true },
    orderBy: { textValue: "asc" },
    take: 1,
  });
  if (used)
    throw new TicketFieldError(
      "CONFLICT",
      "ticket_field.choice_in_use",
      `${used.textValue} is used by ${used._count._all} ${used._count._all === 1 ? "ticket" : "tickets"}. Change those tickets first.`,
    );
}

export async function createTicketField(
  deps: TicketFieldDeps,
  input: CreateTicketFieldInput & { spaceId: string },
): Promise<TicketField> {
  const board = await ensureBoard(deps.prisma, input.spaceId);
  const choices = input.choices ?? [];
  const row = await deps.prisma.$transaction(async (tx) => {
    await lockBoard(tx, board.id);
    const existing = await listTicketFields(tx, board.id);
    if (existing.length >= TICKET_FIELDS_MAX)
      throw new TicketFieldError(
        "BAD_REQUEST",
        "ticket_field.limit",
        `A board has at most ${TICKET_FIELDS_MAX} fields.`,
      );
    if (existing.some((field) => field.name === input.name))
      throw new TicketFieldError(
        "CONFLICT",
        "ticket_field.name_taken",
        `A field named ${input.name} already exists.`,
      );
    const created = await tx.ticketField.create({
      data: {
        boardId: board.id,
        spaceId: input.spaceId,
        name: input.name,
        type: input.type,
        required: input.required,
        choices,
      },
    });
    if (input.required) {
      const lacking = await ticketsLackingValue(tx, board.id, created.id);
      if (lacking > 0) {
        const value = checkDefaultValue(
          { name: input.name, type: input.type, choices },
          input.defaultValue,
          lacking,
        );
        await backfill(tx, { id: created.id, type: input.type }, board.id, value);
      }
    }
    return created;
  });
  await deps.onTicketChange?.({ spaceId: input.spaceId, boardId: board.id });
  return toTicketFieldDto(row);
}

export async function updateTicketField(
  deps: TicketFieldDeps,
  input: UpdateTicketFieldInput & { spaceId: string },
): Promise<TicketField> {
  const board = await ensureBoard(deps.prisma, input.spaceId);
  const row = await deps.prisma.$transaction(async (tx) => {
    await lockBoard(tx, board.id);
    const current = await tx.ticketField.findFirst({
      where: { id: input.id, spaceId: input.spaceId, boardId: board.id },
    });
    if (!current) throw notFound();
    const field = toTicketFieldDto(current);
    if (input.choices?.length && field.type !== "text")
      throw new TicketFieldError(
        "BAD_REQUEST",
        "ticket_field.choices_not_text",
        "Only a text field has choices.",
      );
    if (input.name !== undefined && input.name !== current.name) {
      const taken = await tx.ticketField.findFirst({
        where: { boardId: board.id, name: input.name },
        select: { id: true },
      });
      if (taken)
        throw new TicketFieldError(
          "CONFLICT",
          "ticket_field.name_taken",
          `A field named ${input.name} already exists.`,
        );
    }
    const choices = input.choices ?? current.choices;
    if (input.choices) await rejectChoicesInUse(tx, current.id, input.choices);
    if (input.required && !current.required) {
      const lacking = await ticketsLackingValue(tx, board.id, current.id);
      if (lacking > 0) {
        const value = checkDefaultValue({ ...field, choices }, input.defaultValue, lacking);
        await backfill(tx, field, board.id, value);
      }
    }
    return tx.ticketField.update({
      where: { id: current.id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.required !== undefined ? { required: input.required } : {}),
        ...(input.choices !== undefined ? { choices: input.choices } : {}),
      },
    });
  });
  await deps.onTicketChange?.({ spaceId: input.spaceId, boardId: board.id });
  return toTicketFieldDto(row);
}

export async function removeTicketField(
  deps: TicketFieldDeps,
  input: RemoveTicketFieldInput & { spaceId: string },
): Promise<{ ok: true }> {
  const board = await ensureBoard(deps.prisma, input.spaceId);
  await deps.prisma.$transaction(async (tx) => {
    await lockBoard(tx, board.id);
    const { count } = await tx.ticketField.deleteMany({
      where: { id: input.id, spaceId: input.spaceId, boardId: board.id },
    });
    if (!count) throw notFound();
  });
  await deps.onTicketChange?.({ spaceId: input.spaceId, boardId: board.id });
  return { ok: true };
}
