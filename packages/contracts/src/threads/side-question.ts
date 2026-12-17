import * as z from "zod";
import { botId } from "../rpc/inputs.js";

export const SIDE_QUESTION_MAX_LENGTH = 4_000;
export const SIDE_ANSWER_MAX_LENGTH = 8_000;
/** Earlier exchanges a side chat sends back with a follow-up; older ones drop off. */
export const SIDE_CHAT_MAX_TURNS = 10;

const question = z.string().trim().min(1).max(SIDE_QUESTION_MAX_LENGTH);

const SideChatTurnSchema = z.object({
  question,
  answer: z.string().max(SIDE_ANSWER_MAX_LENGTH),
});
export type SideChatTurn = z.infer<typeof SideChatTurnSchema>;

/**
 * A question asked beside a bot's chat. The chat is read for context but never written to;
 * the side chat's earlier turns live only on the asking client.
 */
export const sideQuestionInput = botId.extend({
  question,
  turns: z.array(SideChatTurnSchema).max(SIDE_CHAT_MAX_TURNS).default([]),
});
