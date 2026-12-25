import { chatSnoozed, createChatQueues } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useSyncExternalStore } from "react";
import type { inboxAccountTitle } from "../api/server-menu";
import type { ParkedAccount, ServerSession } from "../api/server-sessions";
import type { SessionRequest } from "../api/session-request";
import { accountKey } from "../preferences/all-accounts";
import type { InboxItem, InboxSpace, InboxSpaceItem, PinnedChat } from "./inbox-spaces";
import type { InboxChatKind } from "./inbox-swipe";

type ParkedChat = Extract<InboxSpaceItem, { type: "bot" | "group" }>;

/**
 * Splits a parked account's non-snoozed chats into pinned avatar tiles (server order, matching
 * single-server mode) and unpinned rows (most recent first), never duplicating a chat in both.
 */
export function parkedInboxChats(
  space: Pick<InboxSpace, "bots" | "groups">,
  now: number,
): { pinned: PinnedChat[]; chats: ParkedChat[] } {
  const pinned: PinnedChat[] = [];
  const chats: ParkedChat[] = [];
  for (const bot of space.bots) {
    if (chatSnoozed(bot, now)) continue;
    if (bot.pinned) pinned.push({ kind: "bot", bot });
    else chats.push({ type: "bot", bot });
  }
  for (const group of space.groups) {
    if (chatSnoozed(group, now)) continue;
    if (group.pinned) pinned.push({ kind: "group", group });
    else chats.push({ type: "group", group });
  }
  chats.sort((a, b) => {
    const left = a.type === "bot" ? a.bot : a.group;
    const right = b.type === "bot" ? b.bot : b.group;
    return Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
  });
  return { pinned, chats };
}

export type AccountChat = {
  type: "accountChat";
  key: string;
  account: ParkedAccount;
  chat: ParkedChat;
  spaceId: string;
};
export type AccountPinned = {
  type: "accountPinned";
  key: string;
  account: ParkedAccount;
  chats: PinnedChat[];
  spaceId: string;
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
      space?: Pick<InboxSpace, "id" | "bots" | "groups"> | null;
      pinned: PinnedChat[];
      chats: ParkedChat[];
      totalCount: number;
      status: string | null;
    };

/** Builds the unified mobile inbox rows, keeping each server's pinned avatars atop its own section. */
export function buildUnifiedAccountRows({
  ordered,
  collapsed,
  canPersistOrder,
  activeRows,
  activeChatCount,
  activeHeaderKey,
  hasActiveEnd = true,
}: {
  ordered: readonly UnifiedAccountEntry[];
  collapsed: ReadonlySet<string>;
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
      if (entry.pinned.length > 0) {
        rows.push({
          type: "accountPinned",
          key: `accountPinned:${entry.key}`,
          account: entry.account,
          chats: entry.pinned,
          spaceId: entry.space.id,
        });
      }
      for (const chat of entry.chats) {
        rows.push({
          type: "accountChat",
          key: `${entry.key}:${listRowKey(chat)}`,
          account: entry.account,
          chat,
          spaceId: entry.space.id,
        });
      }
    }
  });
  return rows;
}

export type ParkedPinTarget = {
  account: ParkedAccount;
  spaceId: string;
  kind: InboxChatKind;
  chatId: string;
  pinned: boolean;
};

type ParkedPinResult = { ok: true } | { ok: false; error?: string };

export type ParkedPinDeps = {
  loadServerSession: (
    apiBase: string,
    userId: string,
  ) => Promise<{ ok: true; value: ServerSession | null } | { ok: false }>;
  parkedAccounts: () => ParkedAccount[];
  serverFor: (account: ParkedAccount) => { apiBase: string; headers: Record<string, string> };
  updateSessionChatPin: (
    record: SessionRequest,
    spaceId: string,
    kind: InboxChatKind,
    chatId: string,
    pinned: boolean,
  ) => Promise<ParkedPinResult>;
  isActiveAccount: (account: Pick<ParkedAccount, "apiBase" | "userId">) => boolean;
  cancelQuery: (queryKey: ReturnType<typeof parkedInboxQueryKey>) => Promise<void>;
  updateQueryData: (
    queryKey: ReturnType<typeof parkedInboxQueryKey>,
    kind: InboxChatKind,
    chatId: string,
    pinned: boolean,
  ) => void;
  invalidateQuery: (queryKey: ReturnType<typeof parkedInboxQueryKey>) => Promise<void>;
  notifyInboxChanged: () => void;
};

export function parkedInboxQueryKey(account: Pick<ParkedAccount, "apiBase" | "userId" | "leftAt">) {
  return ["parked-inbox", account.apiBase, account.userId, account.leftAt] as const;
}

/** Collision-free key per (server, user, chat kind, chat id). */
export function parkedPinKey(
  account: Pick<ParkedAccount, "apiBase" | "userId">,
  kind: InboxChatKind,
  chatId: string,
): string {
  return JSON.stringify([account.apiBase, account.userId, kind, chatId]);
}

export function updateSpaceChatPin<T extends Pick<InboxSpace, "bots" | "groups">>(
  space: T | null | undefined,
  kind: InboxChatKind,
  chatId: string,
  pinned: boolean,
): T | null | undefined {
  if (!space) return space;
  if (kind === "bot") {
    let changed = false;
    const bots = space.bots.map((bot) => {
      if (bot.id !== chatId || bot.pinned === pinned) return bot;
      changed = true;
      return { ...bot, pinned };
    });
    return changed ? { ...space, bots } : space;
  }
  let changed = false;
  const groups = space.groups.map((group) => {
    if (group.id !== chatId || group.pinned === pinned) return group;
    changed = true;
    return { ...group, pinned };
  });
  return changed ? { ...space, groups } : space;
}

/** Applies pending optimistic pin overrides for one parked account without touching others. */
export function applyParkedPins<T extends Pick<InboxSpace, "bots" | "groups">>(
  account: Pick<ParkedAccount, "apiBase" | "userId">,
  space: T,
  overrides: ReadonlyMap<string, boolean>,
): T {
  if (overrides.size === 0) return space;
  let botsChanged = false;
  const bots = space.bots.map((bot) => {
    const pinned = overrides.get(parkedPinKey(account, "bot", bot.id));
    if (pinned === undefined || pinned === bot.pinned) return bot;
    botsChanged = true;
    return { ...bot, pinned };
  });
  let groupsChanged = false;
  const groups = space.groups.map((group) => {
    const pinned = overrides.get(parkedPinKey(account, "group", group.id));
    if (pinned === undefined || pinned === group.pinned) return group;
    groupsChanged = true;
    return { ...group, pinned };
  });
  if (!botsChanged && !groupsChanged) return space;
  return {
    ...space,
    bots: botsChanged ? bots : space.bots,
    groups: groupsChanged ? groups : space.groups,
  };
}

let overrideSnapshot: ReadonlyMap<string, boolean> = new Map();
const latestSeq = new Map<string, number>();
const lastConfirmed = new Map<string, boolean>();
const inFlightByAccount = new Map<string, Set<Promise<unknown>>>();
const listeners = new Set<() => void>();
const pinQueue = createChatQueues();

function setOverride(key: string, pinned: boolean | undefined) {
  const next = new Map(overrideSnapshot);
  if (pinned === undefined) {
    if (!next.delete(key)) return;
  } else if (next.get(key) === pinned) {
    return;
  } else {
    next.set(key, pinned);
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

export function useParkedPinOverrides(): ReadonlyMap<string, boolean> {
  return useSyncExternalStore(subscribeOverrides, () => overrideSnapshot);
}

/** Waits for any in-flight pin writes on `account` to settle before switching into it. */
export async function waitForParkedAccountPins(
  account: Pick<ParkedAccount, "apiBase" | "userId">,
): Promise<void> {
  const key = accountKey(account);
  while (true) {
    const active = inFlightByAccount.get(key);
    if (!active?.size) return;
    await Promise.allSettled([...active]);
  }
}

/**
 * Optimistically pins/unpins a chat on a parked account, serializes writes per chat, cancels
 * stale pre-write refetches before updating the cache, and rolls back cleanly on failure.
 */
export function setParkedChatPinned(
  target: ParkedPinTarget,
  deps: ParkedPinDeps,
): Promise<ParkedPinResult> {
  const key = parkedPinKey(target.account, target.kind, target.chatId);
  const acctKey = accountKey(target.account);
  const seq = (latestSeq.get(key) ?? 0) + 1;
  latestSeq.set(key, seq);
  setOverride(key, target.pinned);

  const isNewest = () => latestSeq.get(key) === seq;
  const currentParked = () =>
    deps
      .parkedAccounts()
      .find(
        (entry) =>
          entry.apiBase === target.account.apiBase && entry.userId === target.account.userId,
      );

  const work = pinQueue(key, async (): Promise<ParkedPinResult> => {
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
    const writeSpaceId = target.spaceId || kept.value.spaceId;
    const result = await deps.updateSessionChatPin(
      { ...deps.serverFor(parked), token: kept.value.token },
      writeSpaceId,
      target.kind,
      target.chatId,
      target.pinned,
    );
    const liveParked = currentParked();
    if (result.ok) {
      lastConfirmed.set(key, target.pinned);
      if (liveParked) {
        const queryKey = parkedInboxQueryKey(liveParked);
        await deps.cancelQuery(queryKey);
        deps.updateQueryData(queryKey, target.kind, target.chatId, target.pinned);
        if (isNewest()) {
          lastConfirmed.delete(key);
          setOverride(key, undefined);
          void bestEffort("refresh parked inbox after pin", deps.invalidateQuery(queryKey));
        }
      } else {
        if (isNewest()) {
          lastConfirmed.delete(key);
          setOverride(key, undefined);
        }
        if (deps.isActiveAccount(target.account)) deps.notifyInboxChanged();
      }
      return { ok: true };
    }
    if (isNewest()) {
      const confirmed = lastConfirmed.get(key);
      lastConfirmed.delete(key);
      if (confirmed !== undefined && liveParked) {
        const queryKey = parkedInboxQueryKey(liveParked);
        await deps.cancelQuery(queryKey);
        deps.updateQueryData(queryKey, target.kind, target.chatId, confirmed);
      }
      setOverride(key, undefined);
    }
    return result;
  });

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

/** Clears module state between unit tests. */
export function resetParkedPinsForTest() {
  overrideSnapshot = new Map();
  latestSeq.clear();
  lastConfirmed.clear();
  inFlightByAccount.clear();
  for (const listener of listeners) listener();
}
