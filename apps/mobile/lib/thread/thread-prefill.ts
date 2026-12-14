/**
 * The bot thread that text handed to a new chat, such as routine setup, should land in, once it is
 * known. A cached copy can show another thread until the live one arrives, and that thread's
 * composer is a new one with its own draft, so the text waits for the live copy. A chat that cannot
 * load takes it in the thread on screen.
 */
export function threadPrefillTarget({
  prefill,
  readOnly,
  botId,
  snapshot,
  showingSaved,
  loadFailed,
  shownThreadId,
}: {
  prefill: string | undefined;
  readOnly: boolean;
  botId: string | undefined;
  snapshot: { botId?: string | null } | null;
  showingSaved: boolean;
  loadFailed: boolean;
  shownThreadId: string | undefined;
}): string | undefined {
  if (!prefill || readOnly || !botId || snapshot?.botId !== botId) return undefined;
  return !showingSaved || loadFailed ? shownThreadId : undefined;
}
