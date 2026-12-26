import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { SpaceBot, SpaceGroup } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useQueries } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { useEffect, useSyncExternalStore } from "react";
import { Alert, Platform, Text } from "react-native";
import { currentApiBase, readSessionInbox } from "../../lib/api/api";
import type { MobileBot, MobileGroup } from "../../lib/api/mobile-types";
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
import { updateSessionChatPin } from "../../lib/api/session-request";
import type { ResolvedAppearance } from "../../lib/appearance/appearance";
import { AvatarRow } from "../../lib/bots/avatar-life";
import { inboxCache, useInboxCacheSnapshot } from "../../lib/inbox/inbox-cache";
import { notifyInboxChanged } from "../../lib/inbox/inbox-changes";
import type { InboxItem, InboxSpace } from "../../lib/inbox/inbox-spaces";
import type { InboxChatKind, InboxRowAction } from "../../lib/inbox/inbox-swipe";
import type {
  AccountChat,
  AccountPinned,
  ListRow,
  ParkedPinDeps,
  ParkedPinTarget,
} from "../../lib/inbox/parked-pins";
import {
  applyParkedPins,
  buildUnifiedAccountRows,
  listRowKey,
  parkedInboxChats,
  parkedInboxQueryKey,
  setParkedChatPinned,
  updateSpaceChatPin,
  useParkedPinOverrides,
  waitForParkedAccountPins,
} from "../../lib/inbox/parked-pins";
import { useSnoozeClock } from "../../lib/inbox/use-snooze-clock";
import { hapticImpact, hapticSelection } from "../../lib/native/haptics";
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
import { queryClient } from "../../lib/query/query";
import { DragSafePressable } from "../ui/drag-safe-pressable";
import { accountServer, useAccountSwitching } from "./account-switching";
import { HeadingWithMenu, SWIPE_ROWS } from "./inbox-render-item";
import { BotRow, GroupRow, PinnedTiles, SectionChevron, SelectedChatContext } from "./inbox-rows";
import { createInboxStyles } from "./inbox-styles";

export type { AccountChat, AccountPinned, ListRow };
export { listRowKey };

const PARKED_INBOX_STALE_MS = 60_000;
const PARKED_INBOX_GC_MS = 30 * 60_000;

async function loadInbox(account: ParkedAccount, signal?: AbortSignal) {
  const key = accountKey(account);
  let epoch = inboxCache.syncStart(key);
  let committed = false;
  try {
    const kept = await loadServerSession(account.apiBase, account.userId);
    if (signal?.aborted) return inboxCache.get(key).parked;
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
    if (signal?.aborted) return inboxCache.get(key).parked;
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

const parkedPinDeps: ParkedPinDeps = {
  loadServerSession,
  parkedAccounts,
  serverFor: accountServer,
  updateSessionChatPin: (...args) => updateSessionChatPin(...args),
  isActiveAccount: (account) =>
    currentApiBase() === account.apiBase &&
    currentSessionAccount(account.apiBase)?.userId === account.userId,
  cancelQuery: (queryKey) => queryClient.cancelQueries({ queryKey }),
  updateQueryData: (queryKey, kind, chatId, pinned) => {
    queryClient.setQueryData<Pick<InboxSpace, "bots" | "groups"> | null>(queryKey, (current) =>
      updateSpaceChatPin(current, kind, chatId, pinned),
    );
    const [, apiBase, userId] = queryKey;
    inboxCache.updateChatPin({ apiBase, userId }, kind, chatId, pinned);
  },
  invalidateQuery: (queryKey) => queryClient.invalidateQueries({ queryKey }),
  notifyInboxChanged,
};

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
  const pinOverrides = useParkedPinOverrides();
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
        queryKey: parkedInboxQueryKey(account),
        queryFn: ({ signal }) => loadInbox(account, signal),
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
    const rawSpace = result?.data ?? cachedInboxes.get(key)?.parked ?? null;
    const space = rawSpace ? applyParkedPins(account, rawSpace, pinOverrides) : rawSpace;
    const { pinned, chats } = space ? parkedInboxChats(space, now) : { pinned: [], chats: [] };
    const totalCount = pinned.length + chats.length;
    const title = inboxAccountTitle(account, accounts);
    const status = space
      ? totalCount
        ? null
        : t`No chats`
      : result?.isFetching
        ? t`Loading…`
        : t`Unavailable`;
    return {
      kind: "parked" as const,
      key,
      account,
      title,
      space,
      pinned,
      chats,
      totalCount,
      status,
    };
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
      return buildUnifiedAccountRows({
        ordered,
        collapsed,
        canPersistOrder,
        activeRows,
        activeChatCount,
        activeHeaderKey,
        hasActiveEnd,
      });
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
    open(account: ParkedAccount, callback: () => void) {
      if (switching.canAct()) {
        void switching.switchToAccount(account, callback, () => waitForParkedAccountPins(account));
      }
    },
    async pinChat(
      target: ParkedPinTarget,
      { alertOnError = true }: { alertOnError?: boolean } = {},
    ) {
      if (!switching.canAct()) return;
      const result = await setParkedChatPinned(target, parkedPinDeps);
      if (result.ok) return;
      const message = result.error ?? t`Try again.`;
      const stillRelevant =
        parkedAccounts().some(
          (entry) =>
            entry.apiBase === target.account.apiBase && entry.userId === target.account.userId,
        ) || parkedPinDeps.isActiveAccount(target.account);
      if (alertOnError) {
        if (stillRelevant) Alert.alert(t`Could not update chat`, message);
      } else {
        throw new Error(message);
      }
    },
  };
}

export type ParkedPinChoice = {
  account: ParkedAccount;
  spaceId: string;
  kind: InboxChatKind;
  chat: Pick<MobileBot | MobileGroup | SpaceBot | SpaceGroup, "id" | "name" | "pinned" | "spaceId">;
};

export function AccountInboxRow({
  item,
  accounts,
  appearance,
  day,
  now,
  canOpen,
  onOpenBot,
  onOpenGroup,
  onSelectParkedPin,
  activeHeader,
  activeEnd,
}: {
  item: Exclude<ListRow, InboxItem>;
  accounts: ReturnType<typeof useAccountInboxes>;
  appearance: ResolvedAppearance;
  day: number;
  now: number;
  canOpen: () => boolean;
  onOpenBot: (bot: MobileBot | SpaceBot) => void;
  onOpenGroup: (group: MobileGroup | SpaceGroup) => void;
  onSelectParkedPin: (choice: ParkedPinChoice) => void;
  activeHeader: ReactElement;
  activeEnd: ReactElement;
}) {
  if (item.type === "accountHeader") return activeHeader;
  if (item.type === "accountEnd") return activeEnd;
  if (item.type === "accountTitle") {
    return (
      <AccountHeading
        title={item.title}
        status={item.status}
        collapsed={item.collapsed}
        count={item.count}
        canMoveUp={item.canMoveUp}
        canMoveDown={item.canMoveDown}
        onToggle={() => accounts.toggleAccount(item.accountKey)}
        onMoveUp={() => accounts.moveAccount(item.accountKey, -1)}
        onMoveDown={() => accounts.moveAccount(item.accountKey, 1)}
        appearance={appearance}
      />
    );
  }
  const open = (callback: () => void) => {
    if (!canOpen()) return;
    accounts.open(item.account, callback);
  };
  const pin = (
    kind: InboxChatKind,
    chat: MobileBot | MobileGroup | SpaceBot | SpaceGroup,
    pinned: boolean,
  ) => {
    void accounts.pinChat({
      account: item.account,
      spaceId: chat.spaceId ?? item.spaceId,
      kind,
      chatId: chat.id,
      pinned,
    });
  };
  const longPress = SWIPE_ROWS
    ? undefined
    : (choice: ParkedPinChoice) => {
        if (Platform.OS === "android") hapticImpact();
        onSelectParkedPin(choice);
      };
  if (item.type === "accountPinned") {
    return (
      <AccountPinnedRow
        item={item}
        onOpenBot={(bot) => open(() => onOpenBot({ ...bot, spaceId: bot.spaceId ?? item.spaceId }))}
        onOpenGroup={(group) =>
          open(() => onOpenGroup({ ...group, spaceId: group.spaceId ?? item.spaceId }))
        }
        onPinAction={pin}
        onLongPressChat={longPress}
      />
    );
  }
  const { chat } = item;
  return (
    <AccountChatRow
      item={item}
      day={day}
      now={now}
      onPress={() =>
        open(() => {
          if (chat.type === "bot") onOpenBot({ ...chat.bot, spaceId: item.spaceId });
          else onOpenGroup({ ...chat.group, spaceId: item.spaceId });
        })
      }
      onPinAction={pin}
      onLongPressChat={longPress}
    />
  );
}

export function AccountPinnedRow({
  item,
  onOpenBot,
  onOpenGroup,
  onPinAction,
  onLongPressChat,
}: {
  item: AccountPinned;
  onOpenBot: (bot: MobileBot | SpaceBot) => void;
  onOpenGroup: (group: MobileGroup | SpaceGroup) => void;
  onPinAction: (
    kind: InboxChatKind,
    chat: MobileBot | MobileGroup | SpaceBot | SpaceGroup,
    pinned: boolean,
  ) => void;
  onLongPressChat?: (choice: ParkedPinChoice) => void;
}) {
  const handleAction = (
    kind: InboxChatKind,
    chat: MobileBot | MobileGroup | SpaceBot | SpaceGroup,
    action: InboxRowAction,
  ) => {
    if (action === "pin" || action === "unpin") onPinAction(kind, chat, action === "pin");
  };
  return (
    <SelectedChatContext.Provider value={null}>
      <AvatarRow id={item.key}>
        <PinnedTiles
          chats={item.chats}
          parked
          pinOnly
          onOpenBot={onOpenBot}
          onOpenGroup={onOpenGroup}
          onLongPressBot={
            SWIPE_ROWS || !onLongPressChat
              ? undefined
              : (bot) =>
                  onLongPressChat({
                    account: item.account,
                    spaceId: bot.spaceId ?? item.spaceId,
                    kind: "bot",
                    chat: bot,
                  })
          }
          onLongPressGroup={
            SWIPE_ROWS || !onLongPressChat
              ? undefined
              : (group) =>
                  onLongPressChat({
                    account: item.account,
                    spaceId: group.spaceId ?? item.spaceId,
                    kind: "group",
                    chat: group,
                  })
          }
          onBotAction={(action, bot) => handleAction("bot", bot, action)}
          onGroupAction={(action, group) => handleAction("group", group, action)}
        />
      </AvatarRow>
    </SelectedChatContext.Provider>
  );
}

export function AccountChatRow({
  item,
  day,
  now,
  onPress,
  onPinAction,
  onLongPressChat,
}: {
  item: AccountChat;
  day: number;
  now: number;
  onPress: () => void;
  onPinAction?: (
    kind: InboxChatKind,
    chat: MobileBot | MobileGroup | SpaceBot | SpaceGroup,
    pinned: boolean,
  ) => void;
  onLongPressChat?: (choice: ParkedPinChoice) => void;
}) {
  const { chat } = item;
  const handleAction = onPinAction
    ? (action: InboxRowAction) => {
        if (action !== "pin" && action !== "unpin") return;
        if (chat.type === "bot") onPinAction("bot", chat.bot, action === "pin");
        else onPinAction("group", chat.group, action === "pin");
      }
    : undefined;
  return (
    <SelectedChatContext.Provider value={null}>
      {chat.type === "bot" ? (
        <BotRow
          bot={chat.bot}
          parkedRowKey={item.key}
          pinOnly
          day={day}
          now={now}
          onPress={onPress}
          onAction={handleAction}
          onLongPress={
            !SWIPE_ROWS && onLongPressChat
              ? () =>
                  onLongPressChat({
                    account: item.account,
                    spaceId: chat.bot.spaceId ?? item.spaceId,
                    kind: "bot",
                    chat: chat.bot,
                  })
              : undefined
          }
        />
      ) : (
        <GroupRow
          group={chat.group}
          parkedRowKey={item.key}
          pinOnly
          day={day}
          now={now}
          onPress={onPress}
          onAction={handleAction}
          onLongPress={
            !SWIPE_ROWS && onLongPressChat
              ? () =>
                  onLongPressChat({
                    account: item.account,
                    spaceId: chat.group.spaceId ?? item.spaceId,
                    kind: "group",
                    chat: chat.group,
                  })
              : undefined
          }
        />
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
