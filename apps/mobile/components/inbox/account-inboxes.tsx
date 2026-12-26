import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useQueries } from "@tanstack/react-query";
import { useEffect, useSyncExternalStore } from "react";
import { Text } from "react-native";
import { currentApiBase, readSessionInbox } from "../../lib/api/api";
import { inboxAccountTitle, otherAccounts } from "../../lib/api/server-menu";
import type { ParkedAccount } from "../../lib/api/server-sessions";
import {
  currentSessionAccount,
  forgetServerSession,
  invalidateAccountCache,
  loadServerSession,
  parkedAccounts,
  subscribeParkedAccounts,
} from "../../lib/api/server-sessions";
import type { ResolvedAppearance } from "../../lib/appearance/appearance";
import { inboxCache, useInboxCacheSnapshot } from "../../lib/inbox/inbox-cache";
import type { InboxItem, InboxSpace } from "../../lib/inbox/inbox-spaces";
import { inboxItemKey, parkedInboxChats } from "../../lib/inbox/inbox-spaces";
import { useSnoozeClock } from "../../lib/inbox/use-snooze-clock";
import { hapticSelection } from "../../lib/native/haptics";
import { native, useThemedStyles } from "../../lib/native/native";
import { useAppForeground } from "../../lib/platform/app-foreground";
import {
  accountKey,
  moveAccount,
  orderAccounts,
  toggleCollapsedAccount,
  useAccountOrder,
  useAllAccounts,
  useCollapsedAccounts,
} from "../../lib/preferences/all-accounts";
import { DragSafePressable } from "../ui/drag-safe-pressable";
import { accountServer, useAccountSwitching } from "./account-switching";
import { HeadingWithMenu } from "./inbox-render-item";
import { BotRow, GroupRow, SectionChevron, SelectedChatContext } from "./inbox-rows";
import { createInboxStyles } from "./inbox-styles";

type AccountChat = {
  type: "accountChat";
  key: string;
  account: ParkedAccount;
  chat: ReturnType<typeof parkedInboxChats>[number];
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
  | AccountChat
  | AccountTitleRow
  | { type: "accountHeader"; key: string }
  | { type: "accountEnd"; key: string };

export function listRowKey(row: ListRow) {
  return row.type === "accountChat" ||
    row.type === "accountTitle" ||
    row.type === "accountHeader" ||
    row.type === "accountEnd"
    ? row.key
    : inboxItemKey(row);
}

const PARKED_INBOX_STALE_MS = 60_000;
const PARKED_INBOX_GC_MS = 30 * 60_000;

async function loadInbox(account: ParkedAccount) {
  const key = accountKey(account);
  let epoch = inboxCache.syncStart(key);
  let committed = false;
  try {
    const kept = await loadServerSession(account.apiBase, account.userId);
    if (!kept.ok) return inboxCache.get(key).parked;
    if (!kept.value || !parkedAccounts().includes(account)) {
      if (!kept.value && epoch === inboxCache.epoch(key)) {
        invalidateAccountCache(account.apiBase, account.userId);
      }
      return null;
    }
    const { token, spaceId } = kept.value;
    const session = { ...accountServer(account), token };
    let unauthorized = false;
    let fresh = await readSessionInbox(session, spaceId, {
      onUnauthorized: () => {
        unauthorized = true;
      },
    });
    if (unauthorized) {
      // Stale request (account was signed out, evicted, switched, or replaced while in flight): abandon cleanly.
      if (epoch !== inboxCache.epoch(key) || !parkedAccounts().includes(account)) {
        return null;
      }
      // Immediately clear cached rows for the rejected Space/session (memory + disk) before
      // probing whether the token itself is still valid.
      invalidateAccountCache(account.apiBase, account.userId);
      if (spaceId) {
        // A deleted or inaccessible Space also returns 401; probe without the Space header
        // before evicting the parked session itself.
        unauthorized = false;
        epoch = inboxCache.syncStart(key);
        fresh = await readSessionInbox(session, "", {
          onUnauthorized: () => {
            unauthorized = true;
          },
        });
        if (epoch !== inboxCache.epoch(key) || !parkedAccounts().includes(account)) {
          return null;
        }
        if (!fresh && !unauthorized) {
          // Keep the parked session on a transient fallback error; its rejected cache is already cleared.
          return null;
        }
      }
    }
    if (unauthorized) {
      // Only evict if this parked account still holds the rejected token (not a newer sign-in).
      if (parkedAccounts().includes(account)) {
        const currentKept = await loadServerSession(account.apiBase, account.userId);
        if (currentKept.ok && (!currentKept.value || currentKept.value.token === token)) {
          invalidateAccountCache(account.apiBase, account.userId);
          await forgetServerSession(account.apiBase, account.userId);
        }
      }
      return null;
    }
    if (!fresh) {
      // Keep any local-first snapshot on transient offline failures instead of regressing to Unavailable.
      return inboxCache.get(key).parked;
    }
    if (epoch !== inboxCache.epoch(key) || !parkedAccounts().includes(account)) {
      return null;
    }
    const parkedSnapshot = {
      id: fresh.id,
      name: fresh.name,
      bots: fresh.bots,
      groups: fresh.groups,
      botSections: fresh.botSections,
      savedAt: Date.now(),
    };
    committed = inboxCache.commitLive(key, epoch, { parked: parkedSnapshot });
    if (committed) inboxCache.persistAccount(account, epoch);
    return inboxCache.get(key).parked ?? parkedSnapshot;
  } finally {
    if (!committed) inboxCache.syncFail(key, epoch);
  }
}

export function useAccountInboxes(
  enabled: boolean,
  visible: boolean,
  activeSpaces: InboxSpace[],
  activeUserId?: string,
) {
  const { t } = useLingui();
  const current = currentApiBase();
  const sessionAccount = useSyncExternalStore(subscribeParkedAccounts, () =>
    currentSessionAccount(current),
  );
  const active = sessionAccount ?? (activeUserId ? { userId: activeUserId, email: "" } : undefined);
  const parked = useSyncExternalStore(subscribeParkedAccounts, parkedAccounts);
  const showAll = useAllAccounts();
  const savedOrder = useAccountOrder();
  const collapsed = useCollapsedAccounts();
  const cachedInboxes = useInboxCacheSnapshot();
  const others = enabled && showAll ? otherAccounts(current, active, parked) : [];
  const foreground = useAppForeground();
  const switching = useAccountSwitching(current, active);
  // Hydrate any newly enabled parked account from disk immediately so it paints before network answers.
  useEffect(() => {
    for (const account of others) {
      if (inboxCache.get(accountKey(account)).source === "empty") {
        void bestEffort("hydrate parked account inbox", inboxCache.hydrateParkedAccount(account));
      }
    }
  }, [others]);
  const results = useQueries({
    queries: others.map((account) => {
      const entry = cachedInboxes.get(accountKey(account));
      const cached = entry?.parked;
      return {
        queryKey: ["parked-inbox", account.apiBase, account.userId] as const,
        queryFn: () => loadInbox(account),
        enabled: visible && foreground,
        staleTime: PARKED_INBOX_STALE_MS,
        gcTime: PARKED_INBOX_GC_MS,
        ...(cached
          ? {
              initialData: cached,
              // Disk-hydrated snapshots always revalidate in the background; live snapshots stay warm for staleTime.
              initialDataUpdatedAt: entry.source === "live" ? cached.savedAt : 0,
            }
          : {}),
      };
    }),
  });
  const now = useSnoozeClock([
    ...activeSpaces.flatMap((space) => [...space.bots, ...space.groups]),
    ...others.flatMap((account, index) => {
      const data = results[index]?.data ?? cachedInboxes.get(accountKey(account))?.parked;
      return data ? [...data.bots, ...data.groups] : [];
    }),
  ]);
  const accountInUse = { apiBase: current, email: active?.email ?? "" };
  const accounts = [accountInUse, ...others];
  const activeKey = accountKey({ apiBase: current, userId: active?.userId ?? "" });
  const parkedEntries = others.map((account, index) => {
    const result = results[index];
    const key = accountKey(account);
    const space = result?.data ?? cachedInboxes.get(key)?.parked ?? null;
    const shown = space ? parkedInboxChats(space, now) : [];
    const title = inboxAccountTitle(account, accounts);
    const status = space
      ? shown.length
        ? null
        : t`No chats`
      : result?.isFetching
        ? t`Loading…`
        : t`Unavailable`;
    return { kind: "parked" as const, key, account, title, space, shown, status };
  });
  const defaultEntries = [
    {
      kind: "active" as const,
      key: activeKey,
      title: inboxAccountTitle(accountInUse, accounts),
    },
    ...parkedEntries,
  ];
  const defaultKeys = defaultEntries.map((entry) => entry.key);
  const ordered = orderAccounts(defaultEntries, savedOrder);
  const canPersistOrder = Boolean(active?.userId);
  const multiAccount = others.length > 0;

  return {
    now,
    multiAccount,
    buildRows({
      activeRows,
      activeChatCount,
      activeHeaderKey,
      hasActiveEnd = true,
    }: {
      activeRows: InboxItem[];
      activeChatCount: number;
      activeHeaderKey?: string;
      hasActiveEnd?: boolean;
    }): ListRow[] {
      if (!multiAccount) return activeRows;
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
          count: isCollapsed && entry.shown.length > 0 ? entry.shown.length : undefined,
          canMoveUp,
          canMoveDown,
        });
        if (!isCollapsed && entry.space) {
          for (const chat of entry.shown) {
            rows.push({
              type: "accountChat",
              key: `${entry.key}:${inboxItemKey(chat)}`,
              account: entry.account,
              chat,
              spaceId: entry.space.id,
            });
          }
        }
      });
      return rows;
    },
    toggleAccount(key: string) {
      if (!canPersistOrder && key === activeKey) return;
      void toggleCollapsedAccount(key);
    },
    moveAccount(key: string, direction: -1 | 1) {
      if (!canPersistOrder) return;
      hapticSelection();
      void moveAccount(defaultKeys, key, direction);
    },
    refresh: () => Promise.all(results.map((result) => result.refetch())),
    open(item: AccountChat, callback: () => void) {
      if (switching.canAct()) void switching.switchToAccount(item.account, callback);
    },
  };
}

export function AccountChatRow({
  item,
  day,
  now,
  onPress,
}: {
  item: AccountChat;
  day: number;
  now: number;
  onPress: () => void;
}) {
  const { chat } = item;
  return (
    <SelectedChatContext.Provider value={null}>
      {chat.type === "bot" ? (
        <BotRow bot={chat.bot} parkedRowKey={item.key} day={day} now={now} onPress={onPress} />
      ) : (
        <GroupRow group={chat.group} day={day} now={now} onPress={onPress} />
      )}
    </SelectedChatContext.Provider>
  );
}

export function AccountHeading({
  title,
  status,
  collapsed,
  count,
  canMoveUp,
  canMoveDown,
  onToggle,
  onMoveUp,
  onMoveDown,
  appearance,
}: {
  title: ReturnType<typeof inboxAccountTitle>;
  status?: string | null;
  collapsed: boolean;
  count?: number;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  onToggle: () => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  appearance: ResolvedAppearance;
}) {
  const styles = useThemedStyles(createInboxStyles);
  const { t } = useLingui();
  const label = title.email ? `${title.server} ${title.email}` : title.server;
  return (
    <HeadingWithMenu
      menu={{
        actions: [
          {
            id: "toggle",
            title: collapsed ? t`Expand` : t`Collapse`,
            image: collapsed ? "chevron.down" : "chevron.up",
          },
          ...(canMoveUp ? [{ id: "move-up", title: t`Move up`, image: "arrow.up" as const }] : []),
          ...(canMoveDown
            ? [{ id: "move-down", title: t`Move down`, image: "arrow.down" as const }]
            : []),
        ],
        label: t`Account actions for ${ph({ name: label })}`,
        onAction: (id) => {
          if (id === "toggle") onToggle();
          else if (id === "move-up") onMoveUp?.();
          else if (id === "move-down") onMoveDown?.();
        },
      }}
      appearance={appearance}
    >
      {(press) => (
        <DragSafePressable
          accessibilityRole="button"
          accessibilityLabel={
            collapsed ? t`Expand ${ph({ name: label })}` : t`Collapse ${ph({ name: label })}`
          }
          accessibilityState={{ expanded: !collapsed }}
          accessibilityValue={count === undefined ? undefined : { text: String(count) }}
          onPress={onToggle}
          {...press}
          style={({ pressed }) => [styles.sectionToggle, pressed && styles.rowPressed]}
        >
          <Text style={styles.sectionTitle} numberOfLines={1}>
            {title.server}
            {title.email ? (
              <Text style={{ color: native.tertiaryLabel }}> {title.email}</Text>
            ) : null}
            {status ? <Text style={{ color: native.tertiaryLabel }}> {status}</Text> : null}
          </Text>
          {count === undefined ? null : <Text style={styles.sectionCount}>{count}</Text>}
          <SectionChevron collapsed={collapsed} />
        </DragSafePressable>
      )}
    </HeadingWithMenu>
  );
}
