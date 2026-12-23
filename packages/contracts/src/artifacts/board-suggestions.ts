import * as z from "zod";
import { Id } from "../ids.js";
import { TICKET_TITLE_MAX_LENGTH, TicketPrioritySchema } from "./board.js";

export const BOARD_SUGGESTION_NONCE = "board-suggestions";
export const MAX_BOARD_SUGGESTIONS = 5;
export const BOARD_SUGGESTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const BOARD_SUGGESTION_RETENTION_MS = 30 * BOARD_SUGGESTION_INTERVAL_MS;
export const BoardSuggestionDraft = z.object({
  title: z.string().trim().min(1).max(TICKET_TITLE_MAX_LENGTH),
  description: z.string().trim().min(1).max(3000),
  reason: z.string().trim().min(1).max(700),
  kind: z.enum(["unfinished", "deadline", "opportunity"]),
  priority: TicketPrioritySchema.default("normal"),
  sourceKey: z.string().trim().min(1).max(300),
  sourceLabel: z.string().trim().min(1).max(200),
  sourceUrl: z
    .string()
    .url()
    .max(2000)
    .refine((value) => {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password;
    })
    .optional(),
  dueAt: z.iso.datetime().optional(),
});
export type BoardSuggestionDraft = z.infer<typeof BoardSuggestionDraft>;

export const BoardSuggestionSchema = BoardSuggestionDraft.omit({ sourceKey: true }).extend({
  id: Id,
  botId: Id,
  createdAt: z.string(),
  expiresAt: z.string(),
});
export type BoardSuggestion = z.infer<typeof BoardSuggestionSchema>;

export const BoardSuggestionConfigInput = z.object({
  botId: Id,
  connectionIds: z.array(Id).max(10),
  enabled: z.boolean(),
});
export const BoardSuggestionConfigSchema = BoardSuggestionConfigInput.nullable();
export type BoardSuggestionConfig = z.infer<typeof BoardSuggestionConfigInput>;
export const BoardSuggestionResolveInput = z.discriminatedUnion("action", [
  z.object({ id: Id, action: z.literal("dismiss") }),
  z.object({ id: Id, action: z.literal("snooze"), hours: z.number().int().min(1).max(168) }),
  z.object({
    id: Id,
    action: z.literal("accept"),
    title: BoardSuggestionDraft.shape.title.optional(),
    description: BoardSuggestionDraft.shape.description.optional(),
    priority: TicketPrioritySchema.optional(),
    assigneeBotId: Id.optional(),
  }),
]);
export type BoardSuggestionResolve = z.infer<typeof BoardSuggestionResolveInput>;

export function isBoardSuggestionRun(run: { trigger: string; clientNonce?: string | null }) {
  return (
    run.trigger === "routine" && Boolean(run.clientNonce?.startsWith(`${BOARD_SUGGESTION_NONCE}:`))
  );
}
