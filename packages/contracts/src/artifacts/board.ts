import * as z from "zod";
import { hasNoNulByte, Id, NO_NUL_MESSAGE } from "../ids.js";

export const TICKET_STATUSES = ["todo", "doing", "review", "blocked", "done", "closed"] as const;
export const TicketStatusSchema = z.enum(TICKET_STATUSES);
export type TicketStatus = z.infer<typeof TicketStatusSchema>;

export const TICKET_COMPLETED_STATUSES = ["done", "closed"] as const;
export const TICKET_LIST_SCOPES = ["board", "open", "archived"] as const;
const TicketListScopeSchema = z.enum(TICKET_LIST_SCOPES);
export type TicketListScope = z.infer<typeof TicketListScopeSchema>;

/** `done` is finished-but-open for review; `closed` is terminal, so both stamp completion. */
export function isTicketCompletedStatus(status: TicketStatus): boolean {
  return TICKET_COMPLETED_STATUSES.some((completed) => completed === status);
}

export const TICKET_PRIORITIES = ["low", "normal", "high", "urgent"] as const;
export const TicketPrioritySchema = z.enum(TICKET_PRIORITIES);
export type TicketPriority = z.infer<typeof TicketPrioritySchema>;
const DEFAULT_TICKET_PRIORITY: TicketPriority = "normal";

export const TICKET_TITLE_MAX_LENGTH = 200;
export const TICKET_DESCRIPTION_MAX_LENGTH = 20_000;
const TICKET_PREFIX_MAX_LENGTH = 12;
// Ticket numbers are stored as PostgreSQL Int values.
const TICKET_NUMBER_MAX = 2_147_483_647;
export const TICKET_COMMENT_MAX_LENGTH = 10_000;

const TicketPrefixSchema = z
  .string()
  .trim()
  .min(1)
  .max(TICKET_PREFIX_MAX_LENGTH)
  .regex(
    /^[A-Za-z][A-Za-z0-9]*$/,
    "Prefix must start with a letter and contain only letters and digits",
  );

export function ticketRef(prefix: string, number: number): string {
  return `${prefix}-${number}`;
}

export function parseTicketRef(
  value: string,
  expectedPrefix?: string,
): { prefix: string; number: number } | null {
  const match = /^([A-Za-z][A-Za-z0-9]*)-([1-9][0-9]*)$/.exec(value.trim());
  if (!match) return null;
  const [, rawPrefix, rawNumber] = match;
  if (!rawPrefix || !rawNumber) return null;
  const prefix = rawPrefix.toUpperCase();
  if (expectedPrefix !== undefined && prefix !== expectedPrefix.trim().toUpperCase()) return null;
  const number = Number(rawNumber);
  if (number > TICKET_NUMBER_MAX) return null;
  return { prefix, number };
}

export const BoardSchema = z.object({
  id: Id,
  spaceId: Id,
  name: z.string(),
  ticketPrefix: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Board = z.infer<typeof BoardSchema>;

export const RenameBoardInput = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    ticketPrefix: TicketPrefixSchema.optional(),
  })
  .refine((value) => value.name !== undefined || value.ticketPrefix !== undefined, {
    message: "Provide a name or ticketPrefix",
  });
export type RenameBoardInput = z.infer<typeof RenameBoardInput>;

export const TicketCommentSchema = z.object({
  id: Id,
  ticketId: Id,
  body: z.string(),
  authorBotId: Id.nullable(),
  authorUserId: Id.nullable(),
  authorName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type TicketComment = z.infer<typeof TicketCommentSchema>;

export const TICKET_FIELD_TYPES = ["text", "number", "date"] as const;
export const TicketFieldTypeSchema = z.enum(TICKET_FIELD_TYPES);
export type TicketFieldType = z.infer<typeof TicketFieldTypeSchema>;

export const TICKET_FIELDS_MAX = 20;
export const TICKET_FIELD_NAME_MAX_LENGTH = 60;
export const TICKET_FIELD_CHOICES_MAX = 50;
export const TICKET_FIELD_CHOICE_MAX_LENGTH = 100;
export const TICKET_FIELD_TEXT_MAX_LENGTH = 500;

/** Dates travel as `YYYY-MM-DD` strings. */
export const TicketFieldValueSchema = z.union([
  z.string().max(TICKET_FIELD_TEXT_MAX_LENGTH).refine(hasNoNulByte, NO_NUL_MESSAGE),
  z.number(),
]);
export type TicketFieldValue = z.infer<typeof TicketFieldValueSchema>;

const TicketFieldNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(TICKET_FIELD_NAME_MAX_LENGTH)
  .refine(hasNoNulByte, NO_NUL_MESSAGE);

const TicketFieldChoicesSchema = z
  .array(z.string().trim().min(1).max(TICKET_FIELD_CHOICE_MAX_LENGTH).refine(hasNoNulByte))
  .max(TICKET_FIELD_CHOICES_MAX)
  .refine((choices) => new Set(choices).size === choices.length, {
    message: "Choices must be unique",
  });

export const TicketFieldSchema = z.object({
  id: Id,
  boardId: Id,
  name: z.string(),
  type: TicketFieldTypeSchema,
  required: z.boolean(),
  /** Empty for a number or date field and for free text. */
  choices: z.array(z.string()),
});
export type TicketField = z.infer<typeof TicketFieldSchema>;

export const CreateTicketFieldInput = z
  .object({
    name: TicketFieldNameSchema,
    type: TicketFieldTypeSchema,
    required: z.boolean().default(false),
    choices: TicketFieldChoicesSchema.optional(),
    /** Written to every ticket without a value, and needed only when some ticket lacks one. */
    defaultValue: TicketFieldValueSchema.optional(),
  })
  .refine((value) => value.type === "text" || !value.choices?.length, {
    message: "Only a text field has choices",
    path: ["choices"],
  });
export type CreateTicketFieldInput = z.infer<typeof CreateTicketFieldInput>;

export const UpdateTicketFieldInput = z.object({
  id: Id,
  name: TicketFieldNameSchema.optional(),
  required: z.boolean().optional(),
  /** Replaces the list; empty makes the field free text. */
  choices: TicketFieldChoicesSchema.optional(),
  defaultValue: TicketFieldValueSchema.optional(),
});
export type UpdateTicketFieldInput = z.infer<typeof UpdateTicketFieldInput>;

export const RemoveTicketFieldInput = z.object({ id: Id });
export type RemoveTicketFieldInput = z.infer<typeof RemoveTicketFieldInput>;

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

function isCalendarDay(value: string): boolean {
  const match = ISO_DAY.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (year < 1) return false;
  // setUTCFullYear keeps years 1 to 99 as written, where Date.UTC reads them as 19xx.
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/**
 * Checks a raw value against its field and returns it in the form that is stored: text trimmed,
 * a number or a calendar date as given. The server applies this to every write, and clients use
 * it to reject a value before sending.
 */
export function parseTicketFieldValue(
  field: Pick<TicketField, "name" | "type"> & { choices: readonly string[] },
  value: unknown,
): { value: TicketFieldValue } | { error: string } {
  switch (field.type) {
    case "number":
      return typeof value === "number" && Number.isFinite(value)
        ? { value }
        : { error: `${field.name} must be a number.` };
    case "date":
      return typeof value === "string" && isCalendarDay(value)
        ? { value }
        : { error: `${field.name} must be a date as YYYY-MM-DD.` };
    case "text": {
      const text = typeof value === "string" ? value.trim() : "";
      if (!text || text.length > TICKET_FIELD_TEXT_MAX_LENGTH || !hasNoNulByte(text))
        return {
          error: `${field.name} must be text of 1 to ${TICKET_FIELD_TEXT_MAX_LENGTH} characters.`,
        };
      if (field.choices.length && !field.choices.includes(text))
        return { error: `${field.name} must be one of ${field.choices.join(", ")}.` };
      return { value: text };
    }
  }
}

export const TicketSchema = z.object({
  id: Id,
  boardId: Id,
  spaceId: Id,
  number: z.number().int().positive(),
  ref: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  status: TicketStatusSchema,
  priority: TicketPrioritySchema,
  assigneeBotId: Id.nullable(),
  createdByBotId: Id.nullable(),
  createdByUserId: Id.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().nullable(),
  /** Older servers omit this field and cannot archive tickets. */
  archivedAt: z.string().nullable().optional(),
  /** Only the fields that have a value, by field id. Older servers omit it. */
  fields: z.record(z.string(), TicketFieldValueSchema).default({}),
});
export type Ticket = z.infer<typeof TicketSchema>;

export function ticketInScope(ticket: Ticket, scope: TicketListScope): boolean {
  if (ticket.archivedAt) return scope === "archived";
  return scope === "board" || (scope === "open" && !isTicketCompletedStatus(ticket.status));
}

export const ListTicketsInput = z.object({
  boardId: Id.optional(),
  scope: TicketListScopeSchema.optional(),
  status: TicketStatusSchema.optional(),
  assigneeBotId: Id.optional(),
  q: z.string().trim().max(200).optional(),
});
export type ListTicketsInput = z.infer<typeof ListTicketsInput>;

export const ListTicketsOutput = z.object({
  tickets: z.array(TicketSchema),
  /** The board's fields in the order they were created. Older servers omit it. */
  fields: z.array(TicketFieldSchema).default([]),
});
export type ListTicketsOutput = z.infer<typeof ListTicketsOutput>;

export const GetTicketInput = z
  .object({
    id: Id.optional(),
    ref: z.string().trim().min(1).max(120).optional(),
  })
  .refine((value) => Boolean(value.id) !== Boolean(value.ref), {
    message: "Provide exactly one of id or ref",
  });
export type GetTicketInput = z.infer<typeof GetTicketInput>;

export const CreateTicketInput = z.object({
  boardId: Id.optional(),
  title: z.string().trim().min(1).max(TICKET_TITLE_MAX_LENGTH),
  description: z.string().max(TICKET_DESCRIPTION_MAX_LENGTH).optional(),
  priority: TicketPrioritySchema.default(DEFAULT_TICKET_PRIORITY),
  assigneeBotId: Id,
  /** A value for every required field, by field id. */
  fields: z.record(z.string(), TicketFieldValueSchema).optional(),
});
export type CreateTicketInput = z.infer<typeof CreateTicketInput>;

export const UpdateTicketInput = z.object({
  id: Id,
  title: z.string().trim().min(1).max(TICKET_TITLE_MAX_LENGTH).optional(),
  description: z.string().max(TICKET_DESCRIPTION_MAX_LENGTH).nullable().optional(),
  priority: TicketPrioritySchema.nullable().optional(),
  status: TicketStatusSchema.optional(),
  archived: z.boolean().optional(),
  assigneeBotId: Id.optional(),
  /** Only the listed fields change; null clears an optional field. */
  fields: z.record(z.string(), TicketFieldValueSchema.nullable()).optional(),
});
export type UpdateTicketInput = z.infer<typeof UpdateTicketInput>;

export const MoveTicketInput = z.object({
  id: Id,
  status: TicketStatusSchema,
});
export type MoveTicketInput = z.infer<typeof MoveTicketInput>;

export const CommentTicketInput = z.object({
  ticketId: Id,
  body: z.string().trim().min(1).max(TICKET_COMMENT_MAX_LENGTH),
});
export type CommentTicketInput = z.infer<typeof CommentTicketInput>;

export const BoardEventSchema = z.object({
  spaceId: Id,
  boardId: Id.optional(),
  ticketId: Id.optional(),
  createdAt: z.string(),
});
export type BoardEvent = z.infer<typeof BoardEventSchema>;
