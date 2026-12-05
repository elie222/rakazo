import { CHAT_MOVED_ERROR_CODE } from "@rakazo/contracts";

/** The bot moved this person between its shared and private chats after the chat was read. */
export function isChatMovedError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === CHAT_MOVED_ERROR_CODE;
}

/**
 * Pins a voice call's turns to the chat the call started in and ends the call once the bot moves
 * that person between its shared and private chats.
 */
export function createCallThreadGuard(options: { threadId?: string; onFeedLost: () => void }) {
  let callThreadId = options.threadId;
  return {
    threadId: () => callThreadId,
    recordThreadId: (threadId: string) => {
      callThreadId ??= threadId;
    },
    run: async <T>(request: (expectedThreadId: string | undefined) => Promise<T>): Promise<T> => {
      try {
        return await request(callThreadId);
      } catch (error) {
        if (isChatMovedError(error)) options.onFeedLost();
        throw error;
      }
    },
  };
}
