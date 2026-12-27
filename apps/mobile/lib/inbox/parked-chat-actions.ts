import { chatSnoozed, createChatQueues } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useSyncExternalStore } from "react";
import type { MobileBotSection } from "../api/mobile-types";
import type { inboxAccountTitle } from "../api/server-menu";
import type { ParkedAccount, ServerSession } from "../api/server-sessions";
import type { SessionRequest, SessionRpcResult } from "../api/session-request";
import { accountKey } from "../preferences/all-accounts";
import type { AccountChatFields, AccountChatPatch } from "./inbox-cache";
import type { InboxItem, InboxSpace, InboxSpaceItem, PinnedChat } from "./inbox-spaces";
import type { InboxChatKind } from "./inbox-swipe";

type ParkedChat = Extract<InboxSpaceItem, { type: "bot" | "group" }>;

function sortChatsByRecent(chats: ParkedChat[]): void {
  chats.sort((a, b) => {
    const left = a.type === "bot" ? a.bot : a.group;
    const right = b.type === "bot" ? b.bot : b.group;
    return Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
  });
}

/**
 * Splits a parked account's chats into pinned avatar tiles (server order, matching single-server
 * mode), unpinned active rows (most recent first), and snoozed rows (most recent first), never
 * duplicating a chat across buckets.
 */
export function parkedInboxChats(
  space: Pick<InboxSpace, "bots" | "groups">,
  now: number,
): { pinned: PinnedChat[]; chats: ParkedChat[]; snoozed: ParkedChat[] } {
  const pinned: PinnedChat[] = [];
  const chats: ParkedChat[] = [];
  const snoozed: ParkedChat[] = [];
  for (const bot of space.bots) {
    if (chatSnoozed(bot, now)) snoozed.push({ type: "bot", bot });
    else if (bot.pinned) pinned.push({ kind: "bot", bot });
    else chats.push({ type: "bot", bot });
  }
  for (const group of space.groups) {
    if (chatSnoozed(group, now)) snoozed.push({ type: "group", group });
    else if (group.pinned) pinned.push({ kind: "group", group });
    else chats.push({ type: "group", group });
  }
  sortChatsByRecent(chats);
  sortChatsByRecent(snoozed);
  return { pinned, chats, snoozed };
}

export type AccountChat = {
  type: "accountChat";
  key: string;
  account: ParkedAccount;
  chat: ParkedChat;
  spaceId: string;
  sections: readonly MobileBotSection[];
};
export type AccountPinned = {
  type: "accountPinned";
  key: string;
  account: ParkedAccount;
  chats: PinnedChat[];
  spaceId: string;
  sections: readonly MobileBotSection[];
};
type AccountTitleRow = {
  type: "accountTitle";
  key: string;
  accountKey: string;
  title: ReturnType<typeof inboxAccountTitle>;
  status: string | null;
  collapsed: boolean;
  count?: number;
  canMoveUp: boolean;
  canMoveDown: boolean;
};
export type ListRow =
  | InboxItem
  | AccountPinned
  | AccountChat
  | AccountTitleRow
  | { type: "accountHeader"; key: string }
  | { type: "accountEnd"; key: string };

export function listRowKey(row: ListRow): string {
  switch (row.type) {
    case "accountPinned":
    case "accountChat":
    case "accountTitle":
    case "accountHeader":
    case "accountEnd":
      return row.key;
    case "pinned":
      return "pinned";
    case "heading":
      return `heading-${row.key}`;
    case "bot":
      return row.bot.id;
    case "group":
      return `group-${row.group.id}`;
  }
}

type UnifiedAccountEntry =
  | {
      kind: "active";
      key: string;
      title: ReturnType<typeof inboxAccountTitle>;
    }
  | {
      kind: "parked";
      key: string;
      account: ParkedAccount;
      title: ReturnType<typeof inboxAccountTitle>;
      space?: Pick<InboxSpace, "id" | "bots" | "groups" | "botSections"> | null;
      pinned: PinnedChat[];
      chats: ParkedChat[];
      snoozed: ParkedChat[];
      totalCount: number;
      status: string | null;
    };

/** Builds the unified mobile inbox rows, keeping each server's pinned tiles and snoozed rows in its own section. */
export function buildUnifiedAccountRows({
  ordered,
  collapsed,
  openSections = new Set<string>(),
  snoozedLabel = "Snoozed",
  canPersistOrder,
  activeRows,
  activeChatCount,
  activeHeaderKey,
  hasActiveEnd = true,
}: {
  ordered: readonly UnifiedAccountEntry[];
  collapsed: ReadonlySet<string>;
  openSections?: ReadonlySet<string>;
  snoozedLabel?: string;
  canPersistOrder: boolean;
  activeRows: InboxItem[];
  activeChatCount: number;
  activeHeaderKey?: string;
  hasActiveEnd?: boolean;
}): ListRow[] {
  const rows: ListRow[] = [];
  ordered.forEach((entry, index) => {
    const isCollapsed = collapsed.has(entry.key);
    const canMoveUp = canPersistOrder && index > 0;
    const canMoveDown = canPersistOrder && index < ordered.length - 1;
    if (entry.kind === "active") {
      rows.push({
        type: "accountTitle",
        key: `accountTitle:${entry.key}`,
        accountKey: entry.key,
        title: entry.title,
        status: null,
        collapsed: isCollapsed,
        count: isCollapsed && activeChatCount > 0 ? activeChatCount : undefined,
        canMoveUp,
        canMoveDown,
      });
      if (!isCollapsed) {
        if (activeHeaderKey) rows.push({ type: "accountHeader", key: activeHeaderKey });
        rows.push(...activeRows);
        if (hasActiveEnd) rows.push({ type: "accountEnd", key: "accountEnd" });
      }
      return;
    }
    rows.push({
      type: "accountTitle",
      key: `accountTitle:${entry.key}`,
      accountKey: entry.key,
      title: entry.title,
      status: isCollapsed ? null : entry.status,
      collapsed: isCollapsed,
      count: isCollapsed && entry.totalCount > 0 ? entry.totalCount : undefined,
      canMoveUp,
      canMoveDown,
    });
    if (!isCollapsed && entry.space) {
      const sections = entry.space.botSections;
      if (entry.pinned.length > 0) {
        rows.push({
          type: "accountPinned",
          key: `accountPinned:${entry.key}`,
          account: entry.account,
          chats: entry.pinned,
          spaceId: entry.space.id,
          sections,
        });
      }
      for (const chat of entry.chats) {
        rows.push({
          type: "accountChat",
          key: `${entry.key}:${listRowKey(chat)}`,
          account: entry.account,
          chat,
          spaceId: entry.space.id,
          sections,
        });
      }
      if (entry.snoozed.length > 0) {
        const snoozedKey = `${entry.key}:snoozed`;
        const folded = !openSections.has(snoozedKey);
        rows.push({
          type: "heading",
          key: snoozedKey,
          title: snoozedLabel,
          collapsed: folded,
          count: entry.snoozed.length,
        });
        if (!folded) {
          for (const chat of entry.snoozed) {
            rows.push({
              type: "accountChat",
              key: `${entry.key}:${listRowKey(chat)}`,
              account: entry.account,
              chat,
              spaceId: entry.space.id,
              sections,
            });
          }
        }
      }
    }
  });
  return rows;
}

type ParkedChatOverride = AccountChatFields & { removed?: boolean };

type ParkedChatMutation = {
  account: ParkedAccount;
  spaceId: string;
  kind: InboxChatKind;
  chatId: string;
  patch: AccountChatPatch;
  proc: string;
  body: unknown;
  timeoutMs?: number;
};

type ParkedSectionMutation = {
  account: ParkedAccount;
  spaceId: string;
  proc: "botSections/create" | "botSections/update" | "botSections/remove";
  body: unknown;
};

export type ParkedChatActionDeps = {
  loadServerSession: (
    apiBase: string,
    userId: string,
  ) => Promise<{ ok: true; value: ServerSession | null } | { ok: false }>;
  parkedAccounts: () => ParkedAccount[];
  serverFor: (account: ParkedAccount) => { apiBase: string; headers: Record<string, string> };
  sessionRpc: (
    record: SessionRequest,
    spaceId: string,
    proc: string,
    body?: unknown,
    options?: { timeoutMs?: number; expectJson?: boolean },
  ) => Promise<SessionRpcResult>;
  isActiveAccount: (account: Pick<ParkedAccount, "apiBase" | "userId">) => boolean;
  cancelQuery: (queryKey: ReturnType<typeof parkedInboxQueryKey>) => Promise<void>;
  patchQueryData: (
    queryKey: ReturnType<typeof parkedInboxQueryKey>,
    patch: AccountChatPatch,
  ) => void;
  invalidateQuery: (queryKey: ReturnType<typeof parkedInboxQueryKey>) => Promise<void>;
  notifyInboxChanged: () => void;
};

export function parkedInboxQueryKey(account: Pick<ParkedAccount, "apiBase" | "userId">) {
  return ["parked-inbox", account.apiBase, account.userId] as const;
}

/** Collision-free key per (server, user, chat kind, chat id). */
export function parkedChatKey(
  account: Pick<ParkedAccount, "apiBase" | "userId">,
  kind: InboxChatKind,
  chatId: string,
): string {
  return JSON.stringify([account.apiBase, account.userId, kind, chatId]);
}

function patchSpaceRows<T extends { id: string }>(rows: T[], patch: AccountChatPatch): T[] {
  if (patch.type === "remove") {
    const next = rows.filter((row) => row.id !== patch.chatId);
    return next.length === rows.length ? rows : next;
  }
  let changed = false;
  const next = rows.map((row) => {
    if (row.id !== patch.chatId) return row;
    const entries = Object.entries(patch.update).filter(
      ([field, value]) => value !== undefined && (row as Record<string, unknown>)[field] !== value,
    );
    if (entries.length === 0) return row;
    changed = true;
    return { ...row, ...Object.fromEntries(entries) };
  });
  return changed ? next : rows;
}

export function patchSpaceChat<T extends Pick<InboxSpace, "bots" | "groups">>(
  space: T | null | undefined,
  patch: AccountChatPatch,
): T | null | undefined {
  if (!space) return space;
  const bots = patch.kind === "bot" ? patchSpaceRows(space.bots, patch) : space.bots;
  const groups = patch.kind === "group" ? patchSpaceRows(space.groups, patch) : space.groups;
  if (bots === space.bots && groups === space.groups) return space;
  return { ...space, bots, groups };
}

function applyOverrideToRows<T extends { id: string }>(
  account: Pick<ParkedAccount, "apiBase" | "userId">,
  kind: InboxChatKind,
  rows: T[],
  overrides: ReadonlyMap<string, ParkedChatOverride>,
): T[] {
  let changed = false;
  const next: T[] = [];
  for (const row of rows) {
    const override = overrides.get(parkedChatKey(account, kind, row.id));
    if (!override) {
      next.push(row);
      continue;
    }
    if (override.removed) {
      changed = true;
      continue;
    }
    const { removed: _, ...fields } = override;
    const entries = Object.entries(fields).filter(
      ([field, value]) => value !== undefined && (row as Record<string, unknown>)[field] !== value,
    );
    if (entries.length === 0) {
      next.push(row);
      continue;
    }
    changed = true;
    next.push({ ...row, ...Object.fromEntries(entries) });
  }
  return changed ? next : rows;
}

/** Applies pending optimistic chat overrides for one parked account without touching others. */
export function applyParkedChatOverrides<T extends Pick<InboxSpace, "bots" | "groups">>(
  account: Pick<ParkedAccount, "apiBase" | "userId">,
  space: T,
  overrides: ReadonlyMap<string, ParkedChatOverride>,
): T {
  if (overrides.size === 0) return space;
  const bots = applyOverrideToRows(account, "bot", space.bots, overrides);
  const groups = applyOverrideToRows(account, "group", space.groups, overrides);
  if (bots === space.bots && groups === space.groups) return space;
  return { ...space, bots, groups };
}

let overrideSnapshot: ReadonlyMap<string, ParkedChatOverride> = new Map();
const latestSeq = new Map<string, number>();
const lastConfirmed = new Map<string, AccountChatPatch>();
const inFlightByAccount = new Map<string, Set<Promise<unknown>>>();
const listeners = new Set<() => void>();
const actionQueue = createChatQueues();

function patchToOverride(
  current: ParkedChatOverride | undefined,
  patch: AccountChatPatch,
): ParkedChatOverride {
  if (patch.type === "remove") return { ...current, removed: true };
  return { ...current, ...patch.update };
}

function setOverride(key: string, override: ParkedChatOverride | undefined) {
  const next = new Map(overrideSnapshot);
  if (override === undefined) {
    if (!next.delete(key)) return;
  } else {
    next.set(key, override);
  }
  overrideSnapshot = next;
  for (const listener of listeners) listener();
}

function subscribeOverrides(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useParkedChatOverrides(): ReadonlyMap<string, ParkedChatOverride> {
  return useSyncExternalStore(subscribeOverrides, () => overrideSnapshot);
}

/** Waits for any in-flight chat actions on `account` to settle before switching into it. */
export async function waitForParkedAccountActions(
  account: Pick<ParkedAccount, "apiBase" | "userId">,
): Promise<void> {
  const key = accountKey(account);
  while (true) {
    const active = inFlightByAccount.get(key);
    if (!active?.size) return;
    await Promise.allSettled([...active]);
  }
}

function trackAccountWork<T>(
  account: Pick<ParkedAccount, "apiBase" | "userId">,
  work: Promise<T>,
): Promise<T> {
  const acctKey = accountKey(account);
  let accountWork = inFlightByAccount.get(acctKey);
  if (!accountWork) {
    accountWork = new Set();
    inFlightByAccount.set(acctKey, accountWork);
  }
  accountWork.add(work);
  void work.finally(() => {
    accountWork.delete(work);
    if (accountWork.size === 0) inFlightByAccount.delete(acctKey);
  });
  return work;
}

/**
 * Optimistically applies any chat mutation (archive, pin, unread, snooze, organize, delete) on a
 * parked account, serializes writes per chat, cancels stale pre-write refetches before updating
 * React Query + inboxCache, and rolls back cleanly on failure.
 */
export function runParkedChatMutation(
  mutation: ParkedChatMutation,
  deps: ParkedChatActionDeps,
): Promise<{ ok: true } | { ok: false; error?: string }> {
  const key = parkedChatKey(mutation.account, mutation.kind, mutation.chatId);
  const seq = (latestSeq.get(key) ?? 0) + 1;
  latestSeq.set(key, seq);
  setOverride(key, patchToOverride(overrideSnapshot.get(key), mutation.patch));

  const isNewest = () => latestSeq.get(key) === seq;
  const currentParked = () =>
    deps
      .parkedAccounts()
      .find(
        (entry) =>
          entry.apiBase === mutation.account.apiBase && entry.userId === mutation.account.userId,
      );

  const work = actionQueue(key, async (): Promise<{ ok: true } | { ok: false; error?: string }> => {
    const parked = currentParked();
    if (!parked) {
      if (isNewest()) {
        lastConfirmed.delete(key);
        setOverride(key, undefined);
      }
      return { ok: false };
    }
    const kept = await deps.loadServerSession(parked.apiBase, parked.userId);
    if (!kept.ok || !kept.value || !currentParked()) {
      if (isNewest()) {
        lastConfirmed.delete(key);
        setOverride(key, undefined);
      }
      return { ok: false };
    }
    const writeSpaceId = mutation.spaceId || kept.value.spaceId;
    const result = await deps.sessionRpc(
      { ...deps.serverFor(parked), token: kept.value.token },
      writeSpaceId,
      mutation.proc,
      mutation.body,
      mutation.timeoutMs ? { timeoutMs: mutation.timeoutMs } : undefined,
    );
    const liveParked = currentParked();
    if (result.ok) {
      lastConfirmed.set(key, mutation.patch);
      if (liveParked) {
        const queryKey = parkedInboxQueryKey(liveParked);
        await deps.cancelQuery(queryKey);
        deps.patchQueryData(queryKey, mutation.patch);
        if (isNewest()) {
          lastConfirmed.delete(key);
          setOverride(key, undefined);
          void bestEffort("refresh parked inbox after chat action", deps.invalidateQuery(queryKey));
        }
      } else {
        if (isNewest()) {
          lastConfirmed.delete(key);
          setOverride(key, undefined);
        }
        if (deps.isActiveAccount(mutation.account)) deps.notifyInboxChanged();
      }
      return { ok: true };
    }
    if (isNewest()) {
      const confirmed = lastConfirmed.get(key);
      lastConfirmed.delete(key);
      if (confirmed && liveParked) {
        const queryKey = parkedInboxQueryKey(liveParked);
        await deps.cancelQuery(queryKey);
        deps.patchQueryData(queryKey, confirmed);
      }
      setOverride(key, undefined);
    }
    return { ok: false, error: result.error };
  });

  return trackAccountWork(mutation.account, work);
}

/** Runs a section mutation (create/rename/remove) on a parked account and refreshes its inbox. */
export function runParkedSectionMutation(
  mutation: ParkedSectionMutation,
  deps: ParkedChatActionDeps,
): Promise<{ ok: true } | { ok: false; error?: string }> {
  const work = (async (): Promise<{ ok: true } | { ok: false; error?: string }> => {
    const parked = deps
      .parkedAccounts()
      .find(
        (entry) =>
          entry.apiBase === mutation.account.apiBase && entry.userId === mutation.account.userId,
      );
    if (!parked) return { ok: false };
    const kept = await deps.loadServerSession(parked.apiBase, parked.userId);
    if (!kept.ok || !kept.value) return { ok: false };
    const writeSpaceId = mutation.spaceId || kept.value.spaceId;
    const result = await deps.sessionRpc(
      { ...deps.serverFor(parked), token: kept.value.token },
      writeSpaceId,
      mutation.proc,
      mutation.body,
    );
    if (!result.ok) return { ok: false, error: result.error };
    const liveParked = deps
      .parkedAccounts()
      .find(
        (entry) =>
          entry.apiBase === mutation.account.apiBase && entry.userId === mutation.account.userId,
      );
    if (liveParked) {
      void bestEffort(
        "refresh parked inbox after section change",
        deps.invalidateQuery(parkedInboxQueryKey(liveParked)),
      );
    } else if (deps.isActiveAccount(mutation.account)) {
      deps.notifyInboxChanged();
    }
    return { ok: true };
  })();

  return trackAccountWork(mutation.account, work);
}

/** Clears module state between unit tests. */
export function resetParkedChatActionsForTest() {
  overrideSnapshot = new Map();
  latestSeq.clear();
  lastConfirmed.clear();
  inFlightByAccount.clear();
  for (const listener of listeners) listener();
}
