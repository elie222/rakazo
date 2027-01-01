import { displayIdentityResult, identitySource, readWhenSpaceAvailable } from "@rakazo/core";
import { identityLabels } from "@rakazo/i18n/identity-display";
import { bestEffort } from "@rakazo/logging/best-effort";
import { Directory, File, Paths } from "expo-file-system";
import { currentApiBase, selectedSpaceId } from "../api/api";
import type {
  MobileBot,
  MobileBotSection,
  MobileGroup,
  MobileMe,
  MobileSnapshot,
  MobileSpace,
  MobileSpaceNavigation,
} from "../api/mobile-types";
import {
  currentSessionGeneration,
  loadSessionToken,
  loadVerifiedScope,
  saveVerifiedScope,
} from "../api/session";
import type { VerifiedScope } from "../api/verified-scope";
import { isVerifiedScopeCurrent, verifiedScope, verifiedSpaceId } from "../api/verified-scope";
import { artifactCacheSession } from "../artifacts/artifact-cache-session";
import { getActiveUiLocale } from "../i18n/i18n";
import { cacheFolder } from "../platform/cache-folder";
import { onConversationCleared } from "../thread/conversation-cleared";

export type SavedChatsScope = VerifiedScope & { namespace: string };

export type SavedInbox = {
  bots: MobileBot[];
  groups: MobileGroup[];
  botSections: MobileBotSection[];
  spaces: MobileSpace[];
  me: Pick<MobileMe, "userId" | "spaceId" | "name">;
};

export const SAVED_CHAT_MESSAGES = 100;
export const SAVED_CHATS = 200;
export const SAVED_INBOXES = 10;
const LEGACY_ROOT = "saved-chats-v1";
const ROOT = "saved-chats-v2";
export const SAVED_CHAT_MAX_BYTES = 1024 * 1024;
export const SAVED_CHATS_MAX_BYTES = 20 * 1024 * 1024;
const SAVED_INBOX_ROWS = 200;
const MEMORY_THREAD_LIMIT = 24;
const folder = cacheFolder(ROOT);
const createdDirs = new Set<string>();
const onDiskText = new Map<string, string>();
const threadMemoryCache = new Map<
  string,
  { uri: string; mtime: number; size: number; locale: string; snapshot: MobileSnapshot }
>();

function rememberThread(key: string, file: File, snapshot: MobileSnapshot): void {
  threadMemoryCache.delete(key);
  threadMemoryCache.set(key, {
    uri: file.uri,
    mtime: file.lastModified ?? 0,
    size: file.size,
    locale: getActiveUiLocale(),
    snapshot,
  });
  if (threadMemoryCache.size > MEMORY_THREAD_LIMIT) {
    const oldest = threadMemoryCache.keys().next().value;
    if (oldest !== undefined) threadMemoryCache.delete(oldest);
  }
}

export function savedChatTarget(target: { botId?: string; groupId?: string }): string {
  return target.groupId ? `group:${target.groupId}` : `bot:${target.botId}`;
}

export function matchesSavedChat(snapshot: MobileSnapshot, target: string, threadId?: string) {
  return (
    savedChatTarget(snapshot) === target &&
    (threadId === undefined || snapshot.threadId === threadId)
  );
}

function spaceDirectory(scope: SavedChatsScope): Directory {
  return new Directory(
    Paths.cache,
    ROOT,
    scope.namespace,
    encodeURIComponent(scope.apiBase),
    `user-${encodeURIComponent(scope.userId)}`,
    `space-${encodeURIComponent(scope.spaceId)}`,
  );
}

const savedFileName = (name: string) => `${encodeURIComponent(name)}.json`;

function spaceFile(scope: SavedChatsScope, name: string, createDir = true): File {
  if (createDir) clearLegacySavedChats();
  const root = spaceDirectory(scope);
  if (createDir && !createdDirs.has(root.uri)) {
    if (!root.exists) root.create({ intermediates: true, idempotent: true });
    createdDirs.add(root.uri);
  }
  return new File(root, savedFileName(name));
}

function scopeKey(scope: SavedChatsScope, name: string): string {
  return JSON.stringify([scope.namespace, scope.apiBase, scope.userId, scope.spaceId, name]);
}

function readJson(file: File, key: string): Record<string, unknown> | null {
  if (!file.exists || file.size > SAVED_CHAT_MAX_BYTES) return null;
  const data = JSON.parse(file.textSync());
  return data && typeof data === "object" && data.key === key ? data : null;
}

function isRows(value: unknown): value is Array<{ id: string }> {
  return (
    Array.isArray(value) &&
    value.every((row) => row && typeof row === "object" && typeof row.id === "string")
  );
}

export function readSavedInbox(scope: SavedChatsScope): SavedInbox | null {
  if (!isVerifiedScopeCurrent(scope)) return null;
  try {
    const data = readJson(spaceFile(scope, "inbox"), scopeKey(scope, "inbox"));
    const inbox = data?.inbox as SavedInbox | undefined;
    const me = inbox?.me;
    if (
      !inbox ||
      !isRows(inbox.bots) ||
      !isRows(inbox.groups) ||
      !isRows(inbox.botSections) ||
      !isRows(inbox.spaces) ||
      me?.userId !== scope.userId ||
      typeof me.spaceId !== "string" ||
      typeof me.name !== "string"
    )
      return null;
    return displayIdentityResult(["bootstrap"], inbox, identityLabels()) as SavedInbox;
  } catch {
    return null;
  }
}

export function writeSavedInbox(
  scope: SavedChatsScope,
  navigation: MobileSpaceNavigation,
  me: MobileMe,
): void {
  try {
    navigation = identitySource(navigation);
    const inbox: SavedInbox = {
      bots: navigation.current.bots.slice(0, SAVED_INBOX_ROWS).map(
        ({
          id,
          name,
          color,
          preview,
          unread,
          snoozedUntil,
          pinned,
          spaceId,
          status,
          sectionId,
          parentBotId,
          notifyOnFinish,
          threadId,
          conversationMode,
          updatedAt,
        }) =>
          ({
            id,
            name,
            color,
            preview,
            unread,
            snoozedUntil,
            pinned,
            spaceId,
            status,
            sectionId,
            parentBotId,
            notifyOnFinish,
            threadId,
            conversationMode,
            updatedAt,
          }) as MobileBot,
      ),
      groups: navigation.current.groups.slice(0, SAVED_INBOX_ROWS).map(
        ({
          id,
          name,
          members,
          preview,
          unread,
          snoozedUntil,
          pinned,
          spaceId,
          sectionId,
          updatedAt,
        }) =>
          ({
            id,
            name,
            members,
            sectionId,
            preview,
            unread,
            snoozedUntil,
            pinned,
            spaceId,
            updatedAt,
          }) as MobileGroup,
      ),
      botSections: navigation.current.botSections.slice(0, SAVED_INBOX_ROWS),
      spaces: navigation.spaces.slice(0, 40).map((space) => ({
        ...space,
        bots: space.bots.slice(0, SAVED_INBOX_ROWS),
        groups: space.groups.slice(0, SAVED_INBOX_ROWS),
        externalConversations: [],
      })),
      me: { userId: me.userId, spaceId: me.spaceId, name: me.name },
    };
    if (!isVerifiedScopeCurrent(scope) || me.userId !== scope.userId) return;
    writeSavedFile(scope, "inbox", { key: scopeKey(scope, "inbox"), inbox });
  } catch {}
}

/** Each Space's scope the last read found, so a chat opened later can show its copy at once. */
const knownScopes = new Map<string, SavedChatsScope>();

/** The saved-chat scope of the selected Space, when one was read in this session already. */
export function currentSavedChatsScope(): SavedChatsScope | null {
  const scope = knownScopes.get(selectedSpaceId() ?? "");
  return scope && isVerifiedScopeCurrent(scope) ? scope : null;
}

/** Synchronously returns a cached thread snapshot and its scope when the Space scope is already warm. */
export function peekSavedThread(target: {
  botId?: string;
  groupId?: string;
  chatThreadId?: string;
}): { snapshot: MobileSnapshot; origin: SavedChatsScope } | null {
  if (!target.botId && !target.groupId) return null;
  const scope = currentSavedChatsScope();
  if (!scope) return null;
  const snapshot = readSavedThread(scope, savedChatTarget(target), target.chatThreadId);
  return snapshot ? { snapshot, origin: scope } : null;
}

/**
 * Hydrates a chat's saved snapshot into memory before navigation commits so the thread screen
 * can render cached messages on frame 1 instead of waiting for post-mount effects.
 */
function warmSavedThread(target: {
  botId?: string;
  groupId?: string;
  chatThreadId?: string;
}): void {
  if (!target.botId && !target.groupId) return;
  const key = savedChatTarget(target);
  const scope = currentSavedChatsScope();
  if (scope) {
    readSavedThread(scope, key, target.chatThreadId);
    return;
  }
  void bestEffort(
    "warm saved thread scope",
    savedChatsScope().then((resolved) => {
      if (resolved) readSavedThread(resolved, key, target.chatThreadId);
    }),
  );
}

/** Pre-warms the saved thread snapshot when an Expo Router href targets a bot or group chat. */
export function warmSavedThreadHref(href: unknown): void {
  if (!href || typeof href !== "object") return;
  const route = href as { pathname?: unknown; params?: Record<string, unknown> };
  if (route.pathname !== "/thread" && route.pathname !== "/group-thread") return;
  const params = route.params;
  if (!params || params.messageId || params.sideThreadId) return;
  const botId = typeof params.botId === "string" ? params.botId : undefined;
  const groupId = typeof params.groupId === "string" ? params.groupId : undefined;
  if (botId || groupId) warmSavedThread({ botId, groupId });
}

export async function savedChatsScope(): Promise<SavedChatsScope | null> {
  clearLegacySavedChats();
  const generation = currentSessionGeneration();
  const apiBase = currentApiBase();
  const selectionId = selectedSpaceId();
  const verified = await loadVerifiedScope();
  const spaceId = verifiedSpaceId(selectionId, verified);
  if (!verified || verified.apiBase !== apiBase || !spaceId) return null;
  const scope = await withSessionNamespace({
    apiBase,
    userId: verified.userId,
    spaceId,
    sessionGeneration: generation,
    selectionId,
  });
  if (scope) knownScopes.set(selectionId ?? "", scope);
  return scope;
}

async function withSessionNamespace(scope: VerifiedScope): Promise<SavedChatsScope | null> {
  try {
    const namespace = await artifactCacheSession(await loadSessionToken());
    return isVerifiedScopeCurrent(scope) ? { ...scope, namespace } : null;
  } catch {
    return null;
  }
}

export async function liveSavedChatsScope(signal?: AbortSignal): Promise<SavedChatsScope | null> {
  const session = currentSessionGeneration();
  const saved = await savedChatsScope();
  if (saved) return saved;
  const read = async () => (session === currentSessionGeneration() ? verifiedScope() : null);
  const verified = await (signal ? readWhenSpaceAvailable(read, signal) : read()).catch(() => null);
  return verified ? withSessionNamespace(verified) : null;
}

export async function loadSavedInbox(): Promise<SavedInbox | null> {
  const scope = await savedChatsScope();
  return scope ? readSavedInbox(scope) : null;
}

export function saveInbox(
  verifiedLoad: VerifiedScope,
  navigation: MobileSpaceNavigation,
  me: MobileMe,
): void {
  if (!isVerifiedScopeCurrent(verifiedLoad) || verifiedLoad.userId !== me.userId) return;
  const { sessionGeneration, ...verified } = verifiedLoad;
  void saveVerifiedScope(sessionGeneration, verified);
  void withSessionNamespace(verifiedLoad).then((scope) => {
    if (!scope) return;
    writeSavedInbox(scope, navigation, me);
    forgetUnlistedThreads(scope, navigation.spaces);
  });
}

export function savedThreadSnapshot(snapshot: MobileSnapshot): MobileSnapshot {
  snapshot = identitySource(snapshot);
  // Keep the event `cursor` so a reopening that cannot reach threads/get can resume the
  // subscription from the saved watermark instead of replaying events from -1 (#8448). Replay
  // from a slightly old cursor is idempotent; runs/computer are live-only and stay stripped.
  const { activeRuns: _activeRuns, computer: _computer, ...rest } = snapshot;
  return {
    ...rest,
    messages: snapshot.messages.slice(-SAVED_CHAT_MESSAGES).map((message) => ({
      ...message,
      blocks: message.blocks.map((block) => {
        if (block.kind !== "ask" || block.input !== "secret") return block;
        // Offline cards cannot submit credentials. Keep their visible prompt and status,
        // but never persist hidden credential configuration or protected answers.
        const { credential: _credential, answer: _answer, detail: _detail, ...saved } = block;
        return saved;
      }),
    })),
    olderCursor: null,
    run: null,
  };
}

export function readSavedThread(
  scope: SavedChatsScope,
  target: string,
  threadId?: string,
): MobileSnapshot | null {
  if (!isVerifiedScopeCurrent(scope)) return null;
  try {
    const key = scopeKey(scope, target);
    const file = spaceFile(scope, target, false);
    const cached = threadMemoryCache.get(key);
    if (
      cached &&
      cached.uri === file.uri &&
      cached.locale === getActiveUiLocale() &&
      file.exists &&
      (file.lastModified ?? 0) === cached.mtime &&
      file.size === cached.size
    ) {
      return matchesSavedChat(cached.snapshot, target, threadId) ? cached.snapshot : null;
    }
    const data = readJson(file, key);
    const snapshot = data?.snapshot as MobileSnapshot | undefined;
    if (
      !snapshot ||
      !matchesSavedChat(snapshot, target, threadId) ||
      typeof snapshot.threadId !== "string" ||
      !isRows(snapshot.messages) ||
      !snapshot.messages.every(
        (message) => typeof message.role === "string" && Array.isArray(message.blocks),
      )
    )
      return null;
    const result = displayIdentityResult(
      ["threads", "get"],
      savedThreadSnapshot(snapshot),
      identityLabels(),
    ) as MobileSnapshot;
    rememberThread(key, file, result);
    return result;
  } catch {
    return null;
  }
}

function writeSavedFile(
  scope: SavedChatsScope,
  target: string,
  data: Record<string, unknown>,
): File | null {
  if (!isVerifiedScopeCurrent(scope)) return null;
  const text = JSON.stringify(data);
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > SAVED_CHAT_MAX_BYTES) return null;
  const file = spaceFile(scope, target);
  if (onDiskText.get(file.uri) === text && file.exists && file.size === bytes) return file;
  const isInbox = (name: string) => name === "inbox.json";
  // An inbox makes room among inboxes and a chat among chats; only chats give way to bytes.
  onDiskText.delete(file.uri);
  folder.write(file, text, {
    totalBytes: SAVED_CHATS_MAX_BYTES,
    bytes,
    evictable: (name) => !isInbox(name),
    counts: [
      { matches: isInbox, max: SAVED_INBOXES },
      { matches: (name) => !isInbox(name), max: SAVED_CHATS },
    ],
  });
  onDiskText.set(file.uri, text);
  return file;
}

export function writeSavedThread(
  scope: SavedChatsScope,
  target: string,
  snapshot: MobileSnapshot,
): void {
  if (!isVerifiedScopeCurrent(scope) || savedChatTarget(snapshot) !== target) return;
  try {
    const key = scopeKey(scope, target);
    const trimmed = savedThreadSnapshot(snapshot);
    const file = writeSavedFile(scope, target, {
      key,
      snapshot: trimmed,
    });
    if (file) {
      rememberThread(
        key,
        file,
        displayIdentityResult(["threads", "get"], trimmed, identityLabels()) as MobileSnapshot,
      );
    }
  } catch {}
}

// A cleared chat never reopens showing its old messages, even when it was not open.
onConversationCleared((botId) => forgetSavedThread({ botId }));

/**
 * Drops one chat's saved copy in every Space and account: bot and group IDs are unique, and the
 * Space selected when the clear finishes need not be the one it was cleared in.
 */
function forgetSavedThread(target: { botId?: string; groupId?: string }) {
  const name = savedFileName(savedChatTarget(target));
  for (const [key, entry] of threadMemoryCache) {
    if (entry.uri.endsWith(`/${name}`)) threadMemoryCache.delete(key);
  }
  for (const uri of [...onDiskText.keys()]) {
    if (uri.endsWith(`/${name}`)) onDiskText.delete(uri);
  }
  const remove = (directory: Directory) => {
    for (const entry of directory.list()) {
      if (entry instanceof File) {
        if (entry.name === name) folder.remove(entry);
      } else remove(entry);
    }
  };
  try {
    if (folder.root.exists) remove(folder.root);
  } catch {}
}

const lastListedBySpace = new Map<string, string>();

/** Drops the saved copies of chats the server no longer lists in a Space it does list. */
export function forgetUnlistedThreads(
  scope: SavedChatsScope,
  spaces: readonly Pick<MobileSpace, "id" | "bots" | "groups">[],
): void {
  if (!isVerifiedScopeCurrent(scope)) return;
  try {
    for (const { id: spaceId, bots, groups } of spaces) {
      const directory = spaceDirectory({ ...scope, spaceId });
      const listedKeys = [
        ...bots.map((bot) => savedFileName(savedChatTarget({ botId: bot.id }))),
        ...groups.map((group) => savedFileName(savedChatTarget({ groupId: group.id }))),
      ];
      const signature = listedKeys.join("\0");
      if (lastListedBySpace.get(directory.uri) === signature) continue;
      if (!directory.exists) {
        lastListedBySpace.set(directory.uri, signature);
        continue;
      }
      const listed = new Set([savedFileName("inbox"), ...listedKeys]);
      for (const entry of directory.list()) {
        if (entry instanceof File && !listed.has(entry.name)) {
          folder.remove(entry);
          onDiskText.delete(entry.uri);
          for (const [key, cached] of threadMemoryCache) {
            if (cached.uri === entry.uri) threadMemoryCache.delete(key);
          }
        }
      }
      lastListedBySpace.set(directory.uri, signature);
    }
  } catch {}
}

export function clearSavedChats(): void {
  createdDirs.clear();
  onDiskText.clear();
  threadMemoryCache.clear();
  lastListedBySpace.clear();
  clearLegacySavedChats();
  try {
    folder.clear();
  } catch {}
}

function clearLegacySavedChats(): void {
  try {
    const root = new Directory(Paths.cache, LEGACY_ROOT);
    if (root.exists) root.delete();
  } catch {}
}
