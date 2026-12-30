// Apart from open-chat.ts, so a chat's loading code does not import the notification modules.
let leaveRestored: ((chatId: string) => void) | null = null;

export function setLeaveRestoredChat(leave: ((chatId: string) => void) | null): void {
  leaveRestored = leave;
}

/** The server no longer has this chat. One this launch put back gives way to the list. */
export function restoredChatMissing(chatId: string): void {
  leaveRestored?.(chatId);
}
