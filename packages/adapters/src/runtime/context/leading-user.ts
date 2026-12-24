import type { Context, Message } from "@earendil-works/pi-ai";
import { estimateContextTokens } from "./context-selection.js";
import { CONVERSATION_START } from "./history-replay.prompt.js";

export const openingUser = { role: "user" as const, content: CONVERSATION_START, timestamp: 0 };
export const openingTokens = estimateContextTokens(openingUser);

function leadingUserInsertionIndex(messages: Message[]): number {
  const first = messages.findIndex((message) => message.role !== "system");
  return first >= 0 && messages[first]!.role !== "user" ? first : -1;
}

export function openingCost(messages: Message[]): number {
  return leadingUserInsertionIndex(messages) === -1 ? 0 : openingTokens;
}

/** Some providers require the transcript to start with a user message after system messages. */
export function withLeadingUser(context: Context): Context {
  const index = leadingUserInsertionIndex(context.messages);
  if (index < 0) return context;
  return {
    ...context,
    messages: [...context.messages.slice(0, index), openingUser, ...context.messages.slice(index)],
  };
}
