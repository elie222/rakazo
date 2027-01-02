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

type ChatTarget = { spaceId?: string; revision: string; updatedAt?: string } & (
  | { botId: string; groupId?: undefined }
  | { groupId: string; botId?: undefined }
);

type ThreadWatermark = { threadId: string | undefined; cursor: number | undefined };

const COLD_PRELOAD_LIMIT = 8;

// Only skip an inbox revision after fetching it this session, never just because a file exists.
const handled = new Map<string, string>();
// Remember each preloaded chat's last saved watermark so warm refreshes skip a pre-RPC disk read.
const watermarks = new Map<string, ThreadWatermark>();
let latest = 0;
let running: Promise<void> | null = null;

onConversationCleared((botId) => {
  const suffix = `,${JSON.stringify(savedChatTarget({ botId }))}]`;
  for (const key of watermarks.keys()) {
    if (key.endsWith(suffix)) watermarks.delete(key);
  }
});

function defaultAfterInteractions(task: () => void): void {
  try {
    const rn = require("react-native") as {
      InteractionManager?: {
        runAfterInteractions?: (callback: () => void) => unknown;
      };
    };
    if (typeof rn.InteractionManager?.runAfterInteractions === "function") {
      rn.InteractionManager.runAfterInteractions(task);
      return;
    }
  } catch {
    // Non-RN runtime (Node/Vitest) without react-native available.
  }
  task();
}

function waitForInteractions(afterInteractions: (task: () => void) => void): Promise<void> {
  return new Promise((resolve) => {
    afterInteractions(() => resolve());
  });
}

function updatedAtMs(value: string | undefined): number {
  if (!value) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
}

function compareUpdatedAtDesc(a: ChatTarget, b: ChatTarget): number {
  const aMs = updatedAtMs(a.updatedAt);
  const bMs = updatedAtMs(b.updatedAt);
  if (aMs === bMs) return 0;
  return bMs > aMs ? 1 : -1;
}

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
  const updatedAt = (row: Row) => (row.updatedAt !== undefined ? { updatedAt: row.updatedAt } : {});
  const bot = (row: Row) => ({
    botId: row.id,
    spaceId: row.spaceId,
    revision: revision(row),
    ...updatedAt(row),
  });
  const group = (row: Row) => ({
    groupId: row.id,
    spaceId: row.spaceId,
    revision: revision(row),
    ...updatedAt(row),
  });
  return items.flatMap((item): ChatTarget[] => {
    if (item.type === "pinned")
      return item.chats.map((chat) => (chat.kind === "bot" ? bot(chat.bot) : group(chat.group)));
    if (item.type === "bot") return [bot(item.bot)];
    return item.type === "group" ? [group(item.group)] : [];
  });
}

/** Refresh listed chats after interactions settle, capping cold preloads to recent chats. */
export function preloadChats(
  chats: readonly ChatTarget[],
  afterInteractions: (task: () => void) => void = defaultAfterInteractions,
): Promise<void> {
  const passId = ++latest;
  // These chats belong to the Space selected now; a pass that starts after a switch skips them.
  const selection = selectedSpaceId();
  const pass = async () => {
    if (passId !== latest) return;
    await waitForInteractions(afterInteractions);
    if (passId !== latest || selectedSpaceId() !== selection) return;
    // The inbox changes often; a Space this session already read needs no keychain reads.
    const scope = currentSavedChatsScope() ?? (await savedChatsScope());
    if (scope && scope.selectionId === selection)
      await preloadInto(scope, chats, passId, afterInteractions);
  };
  running = (running ?? Promise.resolve()).then(pass, pass);
  return running;
}

async function preloadInto(
  scope: SavedChatsScope,
  targets: readonly ChatTarget[],
  passId: number,
  afterInteractions: (task: () => void) => void,
) {
  let refusal: unknown;
  let aborted = false;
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
  const orderedCold =
    cold.length > COLD_PRELOAD_LIMIT ? [...cold].sort(compareUpdatedAtDesc) : cold;
  const coldToPreload = orderedCold.slice(0, COLD_PRELOAD_LIMIT);
  const skippedCold = orderedCold.slice(COLD_PRELOAD_LIMIT);

  for (const chat of [...changed, ...coldToPreload]) {
    // After a Space switch these chats belong to another Space; the new one gets its own pass.
    if (!isVerifiedScopeCurrent(scope)) return;
    if (passId !== latest) {
      aborted = true;
      break;
    }
    await waitForInteractions(afterInteractions);
    if (!isVerifiedScopeCurrent(scope)) return;
    if (passId !== latest) {
      aborted = true;
      break;
    }
    // A copy saved under the chat's own Space is the one opening it there reads.
    const chatScope = { ...scope, spaceId: chat.spaceId ?? scope.spaceId };
    const target = savedChatTarget(chat);
    const key = keyOf(chat);
    if (handled.get(key) === chat.revision) continue;
    const knownWatermark = watermarks.get(key);
    const before =
      knownWatermark ??
      (() => {
        const saved = readSavedThread(chatScope, target);
        return saved ? { threadId: saved.threadId, cursor: saved.cursor } : null;
      })();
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
      if (isRetryableError(error)) {
        aborted = true;
        break;
      }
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
    ) {
      if (current) watermarks.set(key, { threadId: current.threadId, cursor: current.cursor });
      else watermarks.delete(key);
      continue;
    }
    if (
      current &&
      current.threadId === snapshot.threadId &&
      (current.cursor ?? -1) > (snapshot.cursor ?? -1)
    ) {
      watermarks.set(key, { threadId: current.threadId, cursor: current.cursor });
      continue;
    }
    writeSavedThread(chatScope, target, snapshot);
    watermarks.set(key, { threadId: snapshot.threadId, cursor: snapshot.cursor });
    handled.set(key, chat.revision);
  }
  if (!aborted && isVerifiedScopeCurrent(scope) && passId === latest) {
    for (const chat of skippedCold) {
      const key = keyOf(chat);
      if (!handled.has(key)) handled.set(key, chat.revision);
    }
  }
  if (refusal) throw refusal;
}
