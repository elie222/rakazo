import { displayIdentityResult, identitySource } from "@rakazo/core";
import { identityLabels } from "@rakazo/i18n/identity-display";
import { Directory, File, Paths } from "expo-file-system";
import { currentApiBase, selectedSpaceId } from "../api/api";
import type { MobileBot, MobileGroup, MobileSpace } from "../api/mobile-types";
import { otherAccounts } from "../api/server-menu";
import { currentSessionAccount, loadServerSession, parkedAccounts } from "../api/server-sessions";
import { currentSessionGeneration, loadVerifiedScope, settledSessionToken } from "../api/session";
import { hasSignedInBefore, rememberSignedIn } from "../auth/returning-user";
import { localCacheDb } from "../cache/local-db";
import { cacheFolder } from "../platform/cache-folder";
import { loadActivityMode } from "../preferences/activity-mode";
import {
  accountKey,
  allAccounts,
  preloadAccountInboxPreferences,
} from "../preferences/all-accounts";
import type { ActiveInboxSnapshot, ParkedInboxSnapshot } from "./inbox-cache";
import { inboxCache } from "./inbox-cache";
import { loadSavedInbox } from "./saved-chats";
import { preloadCollapsedSections } from "./sections/use-collapsed-sections";

const ROOT = "inbox-cache-v1";
const KIND_ACCOUNT_INBOX = "inbox-account";
const MAX_ACCOUNT_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 10 * 1024 * 1024;
const MAX_ACCOUNTS = 20;
const MAX_ROWS = 200;
const MAX_SPACES = 40;
const folder = cacheFolder(ROOT);
const ACCOUNT_INBOX_BUDGET = {
  totalBytes: MAX_TOTAL_BYTES,
  maxCount: MAX_ACCOUNTS,
} as const;

type StoredAccountInbox = {
  key: string;
  active?: ActiveInboxSnapshot;
  parked?: ParkedInboxSnapshot;
};

type StartupSessionState = {
  generation: number;
  hasSession: boolean;
  returningUser: boolean;
  userId?: string;
};

let startupSession: StartupSessionState | null = null;

/** Synchronous session status for the current generation when startup already settled it. */
export function getSettledStartupSession(): StartupSessionState | null {
  return startupSession && startupSession.generation === currentSessionGeneration()
    ? startupSession
    : null;
}

function accountFile(apiBase: string, userId: string): File {
  const dir = new Directory(Paths.cache, ROOT, encodeURIComponent(apiBase));
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  return new File(dir, `user-${encodeURIComponent(userId)}.json`);
}

function sanitizeBotRow<T extends MobileBot | MobileSpace["bots"][number]>(bot: T): T {
  const {
    id,
    name,
    color,
    avatarSet,
    preview,
    unread,
    snoozedUntil,
    pinned,
    spaceId,
    status,
    sectionId,
    parentBotId,
    notifyOnFinish,
    conversationMode,
    updatedAt,
  } = bot;
  return {
    id,
    name,
    color,
    avatarSet,
    preview,
    unread,
    snoozedUntil,
    pinned,
    spaceId,
    status,
    sectionId,
    parentBotId,
    notifyOnFinish,
    ...("threadId" in bot ? { threadId: bot.threadId } : {}),
    ...("title" in bot ? { title: bot.title } : {}),
    ...("runErrorId" in bot ? { runErrorId: bot.runErrorId } : {}),
    conversationMode,
    updatedAt,
  } as T;
}

function sanitizeBots<T extends MobileBot | MobileSpace["bots"][number]>(bots: readonly T[]): T[] {
  return bots.slice(0, MAX_ROWS).map(sanitizeBotRow);
}

function sanitizeGroupRow<T extends MobileGroup | MobileSpace["groups"][number]>(group: T): T {
  const {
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
  } = group;
  return {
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
  } as T;
}

function sanitizeGroups<T extends MobileGroup | MobileSpace["groups"][number]>(
  groups: readonly T[],
): T[] {
  return groups.slice(0, MAX_ROWS).map(sanitizeGroupRow);
}

function sanitizeSpace(space: MobileSpace): MobileSpace {
  return {
    ...space,
    bots: sanitizeBots(space.bots),
    groups: sanitizeGroups(space.groups),
    botSections: space.botSections.slice(0, MAX_ROWS),
    externalConversations: [],
  };
}

function sanitizeActive(snapshot: ActiveInboxSnapshot): ActiveInboxSnapshot {
  const clean = identitySource(snapshot);
  return {
    apiBase: clean.apiBase,
    userId: clean.userId,
    spaceId: clean.spaceId,
    bots: sanitizeBots(clean.bots),
    groups: sanitizeGroups(clean.groups),
    botSections: clean.botSections.slice(0, MAX_ROWS),
    spaces: clean.spaces.slice(0, MAX_SPACES).map(sanitizeSpace),
    me: {
      userId: clean.me.userId,
      spaceId: clean.me.spaceId,
      name: clean.me.name,
      ...(clean.me.botAvatarSet ? { botAvatarSet: clean.me.botAvatarSet } : {}),
      ...(clean.me.labs ? { labs: clean.me.labs } : {}),
    },
    savedAt: clean.savedAt,
  };
}

function sanitizeParked(snapshot: ParkedInboxSnapshot): ParkedInboxSnapshot {
  const clean = identitySource(snapshot);
  return {
    id: clean.id,
    name: clean.name,
    bots: sanitizeBots(clean.bots),
    groups: sanitizeGroups(clean.groups),
    botSections: clean.botSections.slice(0, MAX_ROWS),
    savedAt: clean.savedAt,
  };
}

function isRowArray(value: unknown): value is Array<{ id: string }> {
  return (
    Array.isArray(value) &&
    value.every((row) => Boolean(row) && typeof row === "object" && typeof row.id === "string")
  );
}

function parseStoredAccountInbox(
  raw: string,
  apiBase: string,
  userId: string,
): StoredAccountInbox | null {
  const key = accountKey({ apiBase, userId });
  const parsed = JSON.parse(raw) as StoredAccountInbox | null;
  if (!parsed || typeof parsed !== "object" || parsed.key !== key) return null;
  const active =
    parsed.active &&
    typeof parsed.active.spaceId === "string" &&
    parsed.active.userId === userId &&
    parsed.active.apiBase === apiBase &&
    isRowArray(parsed.active.bots) &&
    isRowArray(parsed.active.groups) &&
    isRowArray(parsed.active.botSections) &&
    isRowArray(parsed.active.spaces)
      ? (displayIdentityResult(
          ["bootstrap"],
          parsed.active,
          identityLabels(),
        ) as ActiveInboxSnapshot)
      : undefined;
  const parked =
    parsed.parked &&
    typeof parsed.parked.id === "string" &&
    isRowArray(parsed.parked.bots) &&
    isRowArray(parsed.parked.groups) &&
    isRowArray(parsed.parked.botSections)
      ? (displayIdentityResult(
          ["bootstrap"],
          parsed.parked,
          identityLabels(),
        ) as ParkedInboxSnapshot)
      : undefined;
  if (!active && !parked) return null;
  return { key, active, parked };
}

function readStoredAccountInbox(apiBase: string, userId: string): StoredAccountInbox | null {
  try {
    if (localCacheDb.isAvailable()) {
      const entry = localCacheDb.get(apiBase, KIND_ACCOUNT_INBOX, userId);
      if (entry) {
        if (entry.byteSize > MAX_ACCOUNT_FILE_BYTES) return null;
        return parseStoredAccountInbox(entry.payload, apiBase, userId);
      }
    }
    const file = accountFile(apiBase, userId);
    if (!file.exists || file.size > MAX_ACCOUNT_FILE_BYTES) return null;
    return parseStoredAccountInbox(file.textSync(), apiBase, userId);
  } catch {
    return null;
  }
}

const onDiskFingerprint = new Map<string, string>();

function fingerprintKey(apiBase: string, userId: string): string {
  return `${encodeURIComponent(apiBase)}/${encodeURIComponent(userId)}`;
}

/** Epoch-fenced disk write for one signed-in account. Drops quietly if signed out before commit. */
export function writeCachedAccountInbox(
  account: { apiBase: string; userId: string },
  epoch: number,
): void {
  const key = accountKey(account);
  if (epoch !== inboxCache.epoch(key)) return;
  const entry = inboxCache.get(key);
  if (entry.source === "empty" || (!entry.active && !entry.parked)) return;
  try {
    const active = entry.active ? sanitizeActive(entry.active) : undefined;
    const parked = entry.parked ? sanitizeParked(entry.parked) : undefined;
    const payload: StoredAccountInbox = {
      key,
      ...(active ? { active } : {}),
      ...(parked ? { parked } : {}),
    };
    if (epoch !== inboxCache.epoch(key)) return;
    // Compare ignoring `savedAt` so an unchanged refresh skips TextEncoder + disk writes.
    const fingerprint = JSON.stringify({
      key,
      ...(active ? { active: { ...active, savedAt: 0 } } : {}),
      ...(parked ? { parked: { ...parked, savedAt: 0 } } : {}),
    });
    const fpKey = fingerprintKey(account.apiBase, account.userId);
    if (localCacheDb.isAvailable()) {
      if (onDiskFingerprint.get(fpKey) === fingerprint) return;
      const text = JSON.stringify(payload);
      const bytes = new TextEncoder().encode(text).length;
      if (bytes > MAX_ACCOUNT_FILE_BYTES) return;
      onDiskFingerprint.delete(fpKey);
      if (
        localCacheDb.set({
          scope: account.apiBase,
          kind: KIND_ACCOUNT_INBOX,
          cacheKey: account.userId,
          payload: text,
          byteSize: bytes,
          budget: ACCOUNT_INBOX_BUDGET,
          guard: () => epoch === inboxCache.epoch(key),
        })
      ) {
        onDiskFingerprint.set(fpKey, fingerprint);
        return;
      }
    }
    const file = accountFile(account.apiBase, account.userId);
    if (onDiskFingerprint.get(fpKey) === fingerprint && file.exists) return;
    const text = JSON.stringify(payload);
    const bytes = new TextEncoder().encode(text).length;
    if (bytes > MAX_ACCOUNT_FILE_BYTES) return;
    onDiskFingerprint.delete(fpKey);
    folder.write(file, text, {
      totalBytes: MAX_TOTAL_BYTES,
      bytes,
      counts: [{ matches: () => true, max: MAX_ACCOUNTS }],
    });
    onDiskFingerprint.set(fpKey, fingerprint);
  } catch {
    // Disk cache is best-effort; memory remains authoritative.
  }
}

/** Forgets one account in memory (bumping its epoch fence) and removes its disk snapshot. */
export function forgetCachedAccountInbox(apiBase: string, userId = ""): void {
  if (!userId) {
    forgetCachedServerInboxes(apiBase);
    return;
  }
  inboxCache.forgetAccount(apiBase, userId);
  onDiskFingerprint.delete(fingerprintKey(apiBase, userId));
  localCacheDb.remove(apiBase, KIND_ACCOUNT_INBOX, userId);
  try {
    const file = accountFile(apiBase, userId);
    if (file.exists) folder.remove(file);
  } catch {
    // Epoch bump already prevents stale reads or writes.
  }
}

/** Forgets every cached account belonging to a removed server. */
export function forgetCachedServerInboxes(apiBase: string): void {
  inboxCache.forgetServer(apiBase);
  const prefix = `${encodeURIComponent(apiBase)}/`;
  for (const fpKey of [...onDiskFingerprint.keys()]) {
    if (fpKey.startsWith(prefix)) onDiskFingerprint.delete(fpKey);
  }
  localCacheDb.removeByScope(apiBase, KIND_ACCOUNT_INBOX);
  try {
    const dir = new Directory(Paths.cache, ROOT, encodeURIComponent(apiBase));
    if (dir.exists) dir.delete();
  } catch {
    // Epoch bump already prevents stale reads or writes.
  }
}

/** Forgets every account's cached inbox in memory and on disk (full sign-out). */
export function clearAllCachedAccountInboxes(): void {
  startupSession = null;
  onDiskFingerprint.clear();
  inboxCache.clearAll();
  localCacheDb.clearKinds([KIND_ACCOUNT_INBOX]);
  try {
    folder.clear();
  } catch {
    // Epoch bumps already prevent stale reads or writes.
  }
}

/** Hydrates one parked account from disk if its SecureStore session is still present. */
export async function hydrateParkedAccountInbox(account: {
  apiBase: string;
  userId: string;
}): Promise<void> {
  const key = accountKey(account);
  if (inboxCache.get(key).source !== "empty") return;
  const epoch = inboxCache.epoch(key);
  const kept = await loadServerSession(account.apiBase, account.userId);
  if (!kept.ok || !kept.value || epoch !== inboxCache.epoch(key)) return;
  const stored = readStoredAccountInbox(account.apiBase, account.userId);
  if (!stored || epoch !== inboxCache.epoch(key)) return;
  inboxCache.hydrate(key, epoch, {
    active: stored.active,
    parked: stored.parked,
  });
}

/**
 * Preloads inbox preferences and local-first snapshots during app startup (after `loadApiBase`),
 * so frame 1 paints active and parked accounts without a spinner or layout jump.
 */
export async function preloadStartupInbox(): Promise<void> {
  const generation = currentSessionGeneration();
  const [token, returningUser] = await Promise.all([
    settledSessionToken(),
    hasSignedInBefore(),
    preloadAccountInboxPreferences(),
    loadActivityMode(),
    preloadCollapsedSections(),
  ]);
  if (generation !== currentSessionGeneration()) return;
  if (token) void rememberSignedIn();

  let activeUserId: string | undefined;
  if (token) {
    const apiBase = currentApiBase();
    const verified = await loadVerifiedScope();
    if (generation !== currentSessionGeneration()) return;
    if (verified && verified.apiBase === apiBase) {
      activeUserId = verified.userId;
      const key = accountKey({ apiBase, userId: verified.userId });
      const epoch = inboxCache.epoch(key);
      const stored = readStoredAccountInbox(apiBase, verified.userId);
      if (stored && epoch === inboxCache.epoch(key)) {
        inboxCache.hydrate(key, epoch, { active: stored.active, parked: stored.parked });
      } else {
        // Fallback to the existing saved-chats inbox copy on upgrade from older versions.
        const legacy = await loadSavedInbox();
        if (
          legacy &&
          epoch === inboxCache.epoch(key) &&
          generation === currentSessionGeneration()
        ) {
          inboxCache.hydrate(key, epoch, {
            active: {
              apiBase,
              userId: legacy.me.userId,
              spaceId: legacy.me.spaceId,
              bots: legacy.bots,
              groups: legacy.groups,
              botSections: legacy.botSections,
              spaces: legacy.spaces,
              me: legacy.me,
              savedAt: Date.now(),
            },
          });
        }
      }
    }

    if (allAccounts.get()) {
      const currentAccount =
        currentSessionAccount(apiBase) ??
        (activeUserId ? { userId: activeUserId, email: "" } : undefined);
      const others = otherAccounts(apiBase, currentAccount, parkedAccounts());
      await Promise.all(others.map((other) => hydrateParkedAccountInbox(other)));
    }
  }

  if (generation === currentSessionGeneration()) {
    startupSession = {
      generation,
      hasSession: Boolean(token),
      returningUser,
      userId: activeUserId,
    };
  }
}

/** Resolves the active account's synchronous bootstrap snapshot (from memory or startup preload). */
export function currentActiveInboxBootstrap(): ActiveInboxSnapshot | null {
  const apiBase = currentApiBase();
  const userId = currentSessionAccount(apiBase)?.userId ?? getSettledStartupSession()?.userId;
  return inboxCache.getActiveForBootstrap(apiBase, userId, selectedSpaceId());
}
