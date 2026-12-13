import * as z from "zod";
import { hasNoNulByte, NO_NUL_MESSAGE } from "../ids.js";

// Apart from board.ts so the account export contract, which the app loads at startup, does not
// pull in the whole board.
export const TICKET_FIELD_TYPES = ["text", "number", "date"] as const;
export const TicketFieldTypeSchema = z.enum(TICKET_FIELD_TYPES);
export type TicketFieldType = z.infer<typeof TicketFieldTypeSchema>;

export const TICKET_FIELD_TEXT_MAX_LENGTH = 500;

/** Dates travel as `YYYY-MM-DD` strings. */
export const TicketFieldValueSchema = z.union([
  z.string().max(TICKET_FIELD_TEXT_MAX_LENGTH).refine(hasNoNulByte, NO_NUL_MESSAGE),
  z.number(),
]);
export type TicketFieldValue = z.infer<typeof TicketFieldValueSchema>;
