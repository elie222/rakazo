import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { SpaceBot, SpaceGroup } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useQueries } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { Platform, Text } from "react-native";
import { currentApiBase, readSessionInbox } from "../../lib/api/api";
import type { MobileBot, MobileBotSection, MobileGroup } from "../../lib/api/mobile-types";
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
import { AvatarRow } from "../../lib/bots/avatar-life";
import { inboxCache, useInboxCacheSnapshot } from "../../lib/inbox/inbox-cache";
import type { InboxItem, InboxSpace } from "../../lib/inbox/inbox-spaces";
import type { InboxChatKind, InboxRowAction } from "../../lib/inbox/inbox-swipe";
import type { AccountChat, AccountPinned, ListRow } from "../../lib/inbox/parked-chat-actions";
import {
  applyParkedChatOverrides,
  buildUnifiedAccountRows,
  listRowKey,
  parkedInboxChats,
  parkedInboxQueryKey,
  useParkedChatOverrides,
  waitForParkedAccountActions,
} from "../../lib/inbox/parked-chat-actions";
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
import { DragSafePressable } from "../ui/drag-safe-pressable";
import { useParkedAccountActions } from "./account-inbox-actions";
import { accountServer, useAccountSwitching } from "./account-switching";
import type { BotOrganizationUpdate } from "./bot-organize-modal";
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

const EMPTY_OTHER_ACCOUNTS: ParkedAccount[] = [];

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
  const chatOverrides = useParkedChatOverrides();
  const cachedInboxes = useInboxCacheSnapshot();
  const activeUserIdKey = active?.userId;
  const activeEmailKey = active?.email;
  const others = useMemo(
    () =>
      enabled && showAll
        ? otherAccounts(
            current,
            activeUserIdKey !== undefined
              ? { userId: activeUserIdKey, email: activeEmailKey ?? "" }
              : undefined,
            parked,
          )
        : EMPTY_OTHER_ACCOUNTS,
    [enabled, showAll, current, activeUserIdKey, activeEmailKey, parked],
  );
  const foreground = useAppForeground();
  const switching = useAccountSwitching(current, active);
  const parkedActions = useParkedAccountActions(switching.canAct);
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
    const space = rawSpace ? applyParkedChatOverrides(account, rawSpace, chatOverrides) : rawSpace;
    const { pinned, chats, snoozed } = space
      ? parkedInboxChats(space, now)
      : { pinned: [], chats: [], snoozed: [] };
    const totalCount = pinned.length + chats.length + snoozed.length;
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
      snoozed,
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
      openSections,
    }: {
      activeRows: InboxItem[];
      activeChatCount: number;
      activeHeaderKey?: string;
      hasActiveEnd?: boolean;
      openSections?: ReadonlySet<string>;
    }): ListRow[] {
      if (!multiAccount) return activeRows;
      return buildUnifiedAccountRows({
        ordered,
        collapsed,
        openSections,
        snoozedLabel: t`Snoozed`,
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
    open(account: ParkedAccount, callback: () => void, spaceId?: string) {
      if (switching.canAct()) {
        // A parked account whose inbox is already cached or live does not need a blocking /health
        // probe before switching; the target thread still opens from local SQLite if offline.
        const skipProbe = inboxCache.get(accountKey(account)).parked !== null;
        void switching.switchToAccount(
          account,
          callback,
          () => waitForParkedAccountActions(account),
          { skipProbe, primeSpaceId: spaceId },
        );
      }
    },
    ...parkedActions,
  };
}

export type ParkedOrganizeChoice = {
  account: ParkedAccount;
  spaceId: string;
  kind: InboxChatKind;
  chat: MobileBot | MobileGroup | SpaceBot | SpaceGroup;
  sections: readonly MobileBotSection[];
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
  onSelectParkedOrganize,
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
  onSelectParkedOrganize: (choice: ParkedOrganizeChoice) => void;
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
  const open = (callback: () => void, spaceId?: string) => {
    if (!canOpen()) return;
    accounts.open(item.account, callback, spaceId);
  };
  const onAction = (
    kind: InboxChatKind,
    chat: MobileBot | MobileGroup | SpaceBot | SpaceGroup,
    action: InboxRowAction,
  ) => {
    void accounts.runChatAction(item.account, chat.spaceId ?? item.spaceId, kind, chat, action);
  };
  const onOrganize = (
    kind: InboxChatKind,
    chat: MobileBot | MobileGroup | SpaceBot | SpaceGroup,
    update: BotOrganizationUpdate,
  ) => {
    void accounts.organizeChat(item.account, chat.spaceId ?? item.spaceId, kind, chat.id, update);
  };
  const onEditSection = (
    kind: InboxChatKind,
    chat: MobileBot | MobileGroup | SpaceBot | SpaceGroup,
    mode: "create" | "rename",
    sections: readonly MobileBotSection[],
  ) => {
    accounts.editSectionFromMenu(
      item.account,
      chat.spaceId ?? item.spaceId,
      kind,
      chat,
      mode,
      sections,
    );
  };
  const onSnooze = (
    kind: InboxChatKind,
    chat: MobileBot | MobileGroup | SpaceBot | SpaceGroup,
    until: string | null,
  ) => {
    void accounts.snoozeChat(item.account, chat.spaceId ?? item.spaceId, kind, chat.id, until);
  };
  const longPress = SWIPE_ROWS
    ? undefined
    : (choice: ParkedOrganizeChoice) => {
        if (Platform.OS === "android") hapticImpact();
        onSelectParkedOrganize(choice);
      };
  if (item.type === "accountPinned") {
    return (
      <AccountPinnedRow
        item={item}
        onOpenBot={(bot) => {
          const spaceId = bot.spaceId ?? item.spaceId;
          open(() => onOpenBot({ ...bot, spaceId }), spaceId);
        }}
        onOpenGroup={(group) => {
          const spaceId = group.spaceId ?? item.spaceId;
          open(() => onOpenGroup({ ...group, spaceId }), spaceId);
        }}
        onAction={onAction}
        onOrganize={onOrganize}
        onEditSection={onEditSection}
        onSnooze={onSnooze}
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
        }, item.spaceId)
      }
      onAction={onAction}
      onOrganize={onOrganize}
      onEditSection={onEditSection}
      onSnooze={onSnooze}
      onLongPressChat={longPress}
    />
  );
}

export function AccountPinnedRow({
  item,
  onOpenBot,
  onOpenGroup,
  onAction,
  onOrganize,
  onEditSection,
  onSnooze,
  onLongPressChat,
}: {
  item: AccountPinned;
  onOpenBot: (bot: MobileBot | SpaceBot) => void;
  onOpenGroup: (group: MobileGroup | SpaceGroup) => void;
  onAction: (
    kind: InboxChatKind,
    chat: MobileBot | MobileGroup | SpaceBot | SpaceGroup,
    action: InboxRowAction,
  ) => void;
  onOrganize?: (
    kind: InboxChatKind,
    chat: MobileBot | MobileGroup | SpaceBot | SpaceGroup,
    update: BotOrganizationUpdate,
  ) => void;
  onEditSection?: (
    kind: InboxChatKind,
    chat: MobileBot | MobileGroup | SpaceBot | SpaceGroup,
    mode: "create" | "rename",
    sections: readonly MobileBotSection[],
  ) => void;
  onSnooze?: (
    kind: InboxChatKind,
    chat: MobileBot | MobileGroup | SpaceBot | SpaceGroup,
    until: string | null,
  ) => void;
  onLongPressChat?: (choice: ParkedOrganizeChoice) => void;
}) {
  return (
    <SelectedChatContext.Provider value={null}>
      <AvatarRow id={item.key}>
        <PinnedTiles
          chats={item.chats}
          parked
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
                    sections: item.sections,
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
                    sections: item.sections,
                  })
          }
          onBotAction={(action, bot) => onAction("bot", bot, action)}
          onGroupAction={(action, group) => onAction("group", group, action)}
          sectionsOf={() => item.sections}
          onOrganize={onOrganize}
          onEditSection={onEditSection}
          onSnooze={onSnooze}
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
  onAction,
  onOrganize,
  onEditSection,
  onSnooze,
  onLongPressChat,
}: {
  item: AccountChat;
  day: number;
  now: number;
  onPress: () => void;
  onAction?: (
    kind: InboxChatKind,
    chat: MobileBot | MobileGroup | SpaceBot | SpaceGroup,
    action: InboxRowAction,
  ) => void;
  onOrganize?: (
    kind: InboxChatKind,
    chat: MobileBot | MobileGroup | SpaceBot | SpaceGroup,
    update: BotOrganizationUpdate,
  ) => void;
  onEditSection?: (
    kind: InboxChatKind,
    chat: MobileBot | MobileGroup | SpaceBot | SpaceGroup,
    mode: "create" | "rename",
    sections: readonly MobileBotSection[],
  ) => void;
  onSnooze?: (
    kind: InboxChatKind,
    chat: MobileBot | MobileGroup | SpaceBot | SpaceGroup,
    until: string | null,
  ) => void;
  onLongPressChat?: (choice: ParkedOrganizeChoice) => void;
}) {
  const { chat } = item;
  const handleAction = onAction
    ? (action: InboxRowAction) => {
        if (chat.type === "bot") onAction("bot", chat.bot, action);
        else onAction("group", chat.group, action);
      }
    : undefined;
  return (
    <SelectedChatContext.Provider value={null}>
      {chat.type === "bot" ? (
        <BotRow
          bot={chat.bot}
          parkedRowKey={item.key}
          day={day}
          now={now}
          onPress={onPress}
          onAction={handleAction}
          sections={item.sections}
          onOrganize={onOrganize}
          onEditSection={onEditSection}
          onSnooze={onSnooze}
          onLongPress={
            !SWIPE_ROWS && onLongPressChat
              ? () =>
                  onLongPressChat({
                    account: item.account,
                    spaceId: chat.bot.spaceId ?? item.spaceId,
                    kind: "bot",
                    chat: chat.bot,
                    sections: item.sections,
                  })
              : undefined
          }
        />
      ) : (
        <GroupRow
          group={chat.group}
          parkedRowKey={item.key}
          day={day}
          now={now}
          onPress={onPress}
          onAction={handleAction}
          sections={item.sections}
          onOrganize={onOrganize}
          onEditSection={onEditSection}
          onSnooze={onSnooze}
          onLongPress={
            !SWIPE_ROWS && onLongPressChat
              ? () =>
                  onLongPressChat({
                    account: item.account,
                    spaceId: chat.group.spaceId ?? item.spaceId,
                    kind: "group",
                    chat: chat.group,
                    sections: item.sections,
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
