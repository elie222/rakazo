import { createListeners } from "@rakazo/core";

const listeners = createListeners<string>();

/** Runs when a bot's conversation is cleared, wherever it was cleared from. */
export function onConversationCleared(listener: (botId: string) => void): () => void {
  return listeners.subscribe(listener);
}

export function notifyConversationCleared(botId: string) {
  listeners.emit(botId);
}
