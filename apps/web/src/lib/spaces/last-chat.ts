import { initialBootstrapTarget } from "../bootstrap-target";
import { readStoredString, writeStoredString } from "../preferences/stored-preference";
import type { ChatTarget } from "../query/query";
import { LAST_CHAT_STORAGE_KEY, selectedSpaceId } from "../query/rpc";

export function rememberLastChat(spaceId: string, chat: ChatTarget): void {
  const path = chat.groupId
    ? `/app/g/${encodeURIComponent(chat.groupId)}`
    : `/app/${encodeURIComponent(chat.botId ?? "")}`;
  writeStoredString(LAST_CHAT_STORAGE_KEY, JSON.stringify({ spaceId, path }));
}

function lastChatPath(): string | null {
  try {
    const saved = JSON.parse(readStoredString(LAST_CHAT_STORAGE_KEY) ?? "null");
    if (typeof saved?.path !== "string") return null;
    const selected = selectedSpaceId();
    if (selected && saved.spaceId !== selected) return null;
    const target = initialBootstrapTarget(saved.path, false);
    return target?.botId || target?.groupId ? saved.path : null;
  } catch {
    return null;
  }
}

/** An app opened without naming a chat starts in the last one; the shell moves on if it is gone. */
export function reopenLastChat(): void {
  const { pathname, search, hash } = window.location;
  if ((pathname !== "/" && pathname !== "/app") || search || hash) return;
  const path = lastChatPath();
  if (path) window.history.replaceState(window.history.state, "", path);
}
