import { displayIdentityResult, identitySource, readWhenSpaceAvailable } from "@rakazo/core";
import { identityLabels } from "@rakazo/i18n/identity-display";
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
import { localCacheDb } from "../cache/local-db";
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
const KIND_INBOX = "saved-inbox";
const KIND_THREAD = "saved-thread";
export const SAVED_CHAT_MAX_BYTES = 1024 * 1024;
export const SAVED_CHATS_MAX_BYTES = 20 * 1024 * 1024;
const SAVED_INBOX_ROWS = 200;
const MEMORY_THREAD_LIMIT = 24;
const SAVED_INBOX_BUDGET = {
  totalBytes: SAVED_CHATS_MAX_BYTES,
  maxCount: SAVED_INBOXES,
  budgetKinds: [KIND_INBOX, KIND_THREAD],
  evictableKinds: [KIND_THREAD],
} as const;
const SAVED_THREAD_BUDGET = {
  totalBytes: SAVED_CHATS_MAX_BYTES,
  maxCount: SAVED_CHATS,
  budgetKinds: [KIND_INBOX, KIND_THREAD],
  evictableKinds: [KIND_THREAD],
} as const;
const folder = cacheFolder(ROOT);
const createdDirs = new Set<string>();
const onDiskText = new Map<string, string>();
const threadMemoryCache = new Map<
  string,
  {
    uri?: string;
    target: string;
    spaceScope: string;
    mtime: number;
    size: number;
    locale: string;
    snapshot: MobileSnapshot;
  }
>();

function sqliteScope(scope: SavedChatsScope): string {
  return JSON.stringify([scope.namespace, scope.apiBase, scope.userId, scope.spaceId]);
}

function rememberThread(
  key: string,
  meta: { uri?: string; target: string; spaceScope: string; mtime: number; size: number },
  snapshot: MobileSnapshot,
): void {
  threadMemoryCache.delete(key);
  threadMemoryCache.set(key, {
    ...meta,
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

function readSavedPayload(
  scope: SavedChatsScope,
  kind: typeof KIND_INBOX | typeof KIND_THREAD,
  target: string,
): Record<string, unknown> | null {
  const key = scopeKey(scope, target);
  if (localCacheDb.isAvailable()) {
    const entry = localCacheDb.get(sqliteScope(scope), kind, target);
    if (entry) {
      if (entry.byteSize > SAVED_CHAT_MAX_BYTES) return null;
      const data = JSON.parse(entry.payload);
      return data && typeof data === "object" && data.key === key ? data : null;
    }
  }
  return readJson(spaceFile(scope, target, false), key);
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
    const data = readSavedPayload(scope, KIND_INBOX, "inbox");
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
    writeSavedEntry(scope, KIND_INBOX, "inbox", { key: scopeKey(scope, "inbox"), inbox });
  } catch {}
}

/** Each Space's scope the last read found, so a chat opened later can show its copy at once. */
const knownScopes = new Map<string, SavedChatsScope>();

/** The saved-chat scope of the selected Space, when one was read in this session already. */
export function currentSavedChatsScope(): SavedChatsScope | null {
  const scope = knownScopes.get(selectedSpaceId() ?? "");
  return scope && isVerifiedScopeCurrent(scope) ? scope : null;
}

/**
 * Primes `knownScopes` right after switching into a known parked account so the first tapped
 * thread can read its SQLite snapshot synchronously on frame 1 without waiting on `verifiedScope`.
 */
export async function primeSavedChatsScope(input: {
  apiBase: string;
  userId: string;
  spaceId: string;
}): Promise<SavedChatsScope | null> {
  if (!input.userId || !input.spaceId || input.apiBase !== currentApiBase()) return null;
  const generation = currentSessionGeneration();
  // Filed under the tapped chat's Space, which opening the chat selects only after this.
  const scope = await withSessionNamespace(
    {
      apiBase: input.apiBase,
      userId: input.userId,
      spaceId: input.spaceId,
      sessionGeneration: generation,
      selectionId: input.spaceId,
    },
    () => input.apiBase === currentApiBase() && generation === currentSessionGeneration(),
  );
  if (scope) knownScopes.set(input.spaceId, scope);
  return scope;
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

async function withSessionNamespace(
  scope: VerifiedScope,
  stillCurrent = () => isVerifiedScopeCurrent(scope),
): Promise<SavedChatsScope | null> {
  try {
    const namespace = await artifactCacheSession(await loadSessionToken());
    return stillCurrent() ? { ...scope, namespace } : null;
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
    const spaceScope = sqliteScope(scope);
    const cached = threadMemoryCache.get(key);
    if (localCacheDb.isAvailable()) {
      if (cached && cached.uri === undefined && cached.locale === getActiveUiLocale()) {
        return matchesSavedChat(cached.snapshot, target, threadId) ? cached.snapshot : null;
      }
      const data = readSavedPayload(scope, KIND_THREAD, target);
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
      rememberThread(key, { target, spaceScope, mtime: 0, size: 0 }, result);
      return result;
    }
    const file = spaceFile(scope, target, false);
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
    rememberThread(
      key,
      { uri: file.uri, target, spaceScope, mtime: file.lastModified ?? 0, size: file.size },
      result,
    );
    return result;
  } catch {
    return null;
  }
}

function writeSavedEntry(
  scope: SavedChatsScope,
  kind: typeof KIND_INBOX | typeof KIND_THREAD,
  target: string,
  data: Record<string, unknown>,
): { uri?: string; mtime: number; size: number } | null {
  if (!isVerifiedScopeCurrent(scope)) return null;
  const text = JSON.stringify(data);
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > SAVED_CHAT_MAX_BYTES) return null;
  if (localCacheDb.isAvailable()) {
    clearLegacySavedChats();
    const cacheKey = scopeKey(scope, target);
    if (onDiskText.get(cacheKey) === text) return { mtime: 0, size: bytes };
    onDiskText.delete(cacheKey);
    if (
      localCacheDb.set({
        scope: sqliteScope(scope),
        kind,
        cacheKey: target,
        payload: text,
        byteSize: bytes,
        budget: kind === KIND_INBOX ? SAVED_INBOX_BUDGET : SAVED_THREAD_BUDGET,
        guard: () => isVerifiedScopeCurrent(scope),
      })
    ) {
      onDiskText.set(cacheKey, text);
      return { mtime: 0, size: bytes };
    }
  }
  const file = spaceFile(scope, target);
  if (onDiskText.get(file.uri) === text && file.exists && file.size === bytes) {
    return { uri: file.uri, mtime: file.lastModified ?? 0, size: file.size };
  }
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
  return { uri: file.uri, mtime: file.lastModified ?? 0, size: file.size };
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
    const written = writeSavedEntry(scope, KIND_THREAD, target, {
      key,
      snapshot: trimmed,
    });
    if (written) {
      rememberThread(
        key,
        { ...written, target, spaceScope: sqliteScope(scope) },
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
  const chatTarget = savedChatTarget(target);
  const name = savedFileName(chatTarget);
  const encodedSuffix = `,${JSON.stringify(chatTarget)}]`;
  for (const [key, entry] of threadMemoryCache) {
    if (entry.target === chatTarget || entry.uri?.endsWith(`/${name}`)) {
      threadMemoryCache.delete(key);
    }
  }
  for (const key of [...onDiskText.keys()]) {
    if (key.endsWith(`/${name}`) || key.endsWith(encodedSuffix)) onDiskText.delete(key);
  }
  localCacheDb.removeByCacheKey(KIND_THREAD, chatTarget);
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
      const spaceScopeObj = { ...scope, spaceId };
      const listedTargets = [
        ...bots.map((bot) => savedChatTarget({ botId: bot.id })),
        ...groups.map((group) => savedChatTarget({ groupId: group.id })),
      ];
      const signature = listedTargets.join("\0");
      if (localCacheDb.isAvailable()) {
        const spaceScope = sqliteScope(spaceScopeObj);
        if (lastListedBySpace.get(spaceScope) !== signature) {
          localCacheDb.removeUnlisted(spaceScope, KIND_THREAD, listedTargets);
          const listedSet = new Set(listedTargets);
          for (const [key, cached] of threadMemoryCache) {
            if (cached.spaceScope === spaceScope && !listedSet.has(cached.target)) {
              threadMemoryCache.delete(key);
            }
          }
          const spacePrefix = `${spaceScope.slice(0, -1)},`;
          const inboxKey = scopeKey(spaceScopeObj, "inbox");
          for (const key of [...onDiskText.keys()]) {
            if (key.startsWith(spacePrefix) && key !== inboxKey) {
              const keyTarget = key.slice(spacePrefix.length, -1);
              if (!listedSet.has(JSON.parse(keyTarget) as string)) onDiskText.delete(key);
            }
          }
          lastListedBySpace.set(spaceScope, signature);
        }
      }
      const directory = spaceDirectory(spaceScopeObj);
      if (lastListedBySpace.get(directory.uri) === signature) continue;
      if (!directory.exists) {
        lastListedBySpace.set(directory.uri, signature);
        continue;
      }
      const listed = new Set([savedFileName("inbox"), ...listedTargets.map(savedFileName)]);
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
  localCacheDb.clearKinds([KIND_INBOX, KIND_THREAD]);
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
