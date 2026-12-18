import { ChatMovedError } from "@rakazo/db";

/**
 * Refuses a send or upload aimed at a chat the client no longer should show: the bot switched
 * between one shared chat and private chats after the client loaded it.
 */
export function assertShownThread(target: { threadId: string }, expectedThreadId?: string) {
  if (expectedThreadId && expectedThreadId !== target.threadId) throw new ChatMovedError();
}
