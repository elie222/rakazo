import { isRetryableError } from "@rakazo/core";
import { selectedSpaceId } from "../api/api";
import type { MobileSnapshot } from "../api/mobile-types";
import { isVerifiedScopeCurrent } from "../api/verified-scope";
import { onConversationCleared } from "../thread/conversation-cleared";
import { chatRpc } from "./chat-rpc";
import type { InboxItem } from "./inbox-spaces";
import type { SavedChatsScope } from "./saved-chats";
import {
  currentSavedChatsScope,
  readSavedThread,
  savedChatsScope,
  savedChatTarget,
  writeSavedThread,
} from "./saved-chats";

type ChatTarget = { spaceId?: string; revision: string } & (
  | { botId: string; groupId?: undefined }
  | { groupId: string; botId?: undefined }
);

// Only skip an inbox revision after fetching it this session, never just because a file exists.
const handled = new Map<string, string>();
let latest = 0;
let running: Promise<void> | null = null;

/** The chats the inbox lists, in every Space, in the order it shows them. */
export function inboxChats(items: readonly InboxItem[]): ChatTarget[] {
  type Row = {
    id: string;
    spaceId?: string;
    updatedAt: string;
    preview: string;
    conversationMode?: string;
  };
  // Bots list their threadId only in the selected Space, and the mode that decides it in every one.
  const revision = (row: Row) => JSON.stringify([row.conversationMode, row.updatedAt, row.preview]);
  const bot = (row: Row) => ({ botId: row.id, spaceId: row.spaceId, revision: revision(row) });
  const group = (row: Row) => ({ groupId: row.id, spaceId: row.spaceId, revision: revision(row) });
  return items.flatMap((item): ChatTarget[] => {
    if (item.type === "pinned")
      return item.chats.map((chat) => (chat.kind === "bot" ? bot(chat.bot) : group(chat.group)));
    if (item.type === "bot") return [bot(item.bot)];
    return item.type === "group" ? [group(item.group)] : [];
  });
}

/** Refresh every listed chat, one request at a time. A newer inbox supersedes queued work. */
export function preloadChats(chats: readonly ChatTarget[]): Promise<void> {
  const passId = ++latest;
  // These chats belong to the Space selected now; a pass that starts after a switch skips them.
  const selection = selectedSpaceId();
  const pass = async () => {
    if (passId !== latest) return;
    // The inbox changes often; a Space this session already read needs no keychain reads.
    const scope = currentSavedChatsScope() ?? (await savedChatsScope());
    if (scope && scope.selectionId === selection) await preloadInto(scope, chats, passId);
  };
  running = (running ?? Promise.resolve()).then(pass, pass);
  return running;
}

async function preloadInto(scope: SavedChatsScope, targets: readonly ChatTarget[], passId: number) {
  let refusal: unknown;
  // New activity in a warm chat should not wait behind the rest of a cold inbox.
  const keyOf = (chat: ChatTarget) =>
    JSON.stringify([scope.namespace, chat.spaceId ?? scope.spaceId, savedChatTarget(chat)]);
  const changed: ChatTarget[] = [];
  const cold: ChatTarget[] = [];
  for (const chat of targets) {
    const revision = handled.get(keyOf(chat));
    if (revision === undefined) cold.push(chat);
    else if (revision !== chat.revision) changed.push(chat);
  }
  for (const chat of [...changed, ...cold]) {
    // After a Space switch these chats belong to another Space; the new one gets its own pass.
    if (!isVerifiedScopeCurrent(scope)) return;
    if (passId !== latest) break;
    // A copy saved under the chat's own Space is the one opening it there reads.
    const chatScope = { ...scope, spaceId: chat.spaceId ?? scope.spaceId };
    const target = savedChatTarget(chat);
    const key = keyOf(chat);
    if (handled.get(key) === chat.revision) continue;
    const before = readSavedThread(chatScope, target);
    let cleared = false;
    const stopWatching = onConversationCleared((botId) => {
      if (botId === chat.botId) cleared = true;
    });
    let snapshot: MobileSnapshot;
    try {
      snapshot = await chatRpc(
        chatScope.spaceId === scope.spaceId ? undefined : chatScope.spaceId,
        "threads/get",
        chat.groupId ? { groupId: chat.groupId } : { botId: chat.botId! },
      );
    } catch (error) {
      if (isRetryableError(error)) break;
      // A denied chat must not prevent the rest of the inbox from warming.
      handled.set(key, chat.revision);
      refusal ??= error;
      continue;
    } finally {
      stopWatching();
    }
    if (!isVerifiedScopeCurrent(scope)) return;
    if (cleared) continue;
    // Don't overwrite a foreground save or roll back a newer event watermark.
    const current = readSavedThread(chatScope, target);
    if (
      Boolean(current) !== Boolean(before) ||
      current?.threadId !== before?.threadId ||
      current?.cursor !== before?.cursor
    )
      continue;
    if (
      current &&
      current.threadId === snapshot.threadId &&
      (current.cursor ?? -1) > (snapshot.cursor ?? -1)
    )
      continue;
    writeSavedThread(chatScope, target, snapshot);
    handled.set(key, chat.revision);
  }
  if (refusal) throw refusal;
}
