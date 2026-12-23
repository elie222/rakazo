import { useLingui } from "@lingui/react/macro";
import { useQueries } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { Text } from "react-native";
import { currentApiBase, readSessionInbox } from "../../lib/api/api";
import { inboxAccountTitle, otherAccounts } from "../../lib/api/server-menu";
import type { ParkedAccount } from "../../lib/api/server-sessions";
import {
  currentSessionAccount,
  loadServerSession,
  parkedAccounts,
  subscribeParkedAccounts,
} from "../../lib/api/server-sessions";
import type { InboxItem, InboxSpace } from "../../lib/inbox/inbox-spaces";
import { inboxItemKey, parkedInboxChats } from "../../lib/inbox/inbox-spaces";
import { useSnoozeClock } from "../../lib/inbox/use-snooze-clock";
import { native, useThemedStyles } from "../../lib/native/native";
import { useAppForeground } from "../../lib/platform/app-foreground";
import { useAllAccounts } from "../../lib/preferences/all-accounts";
import { accountServer, useAccountSwitching } from "./account-switching";
import { BotRow, GroupRow, SelectedChatContext } from "./inbox-rows";
import { createInboxStyles } from "./inbox-styles";

type AccountChat = {
  type: "accountChat";
  key: string;
  account: ParkedAccount;
  chat: ReturnType<typeof parkedInboxChats>[number];
  spaceId: string;
};
export type ListRow =
  | InboxItem
  | AccountChat
  | {
      type: "accountTitle";
      key: string;
      title: ReturnType<typeof inboxAccountTitle>;
      status: string | null;
    }
  | { type: "accountEnd"; key: string };
export function listRowKey(row: ListRow) {
  return row.type === "accountChat" || row.type === "accountTitle" || row.type === "accountEnd"
    ? row.key
    : inboxItemKey(row);
}

async function loadInbox(account: ParkedAccount) {
  const kept = await loadServerSession(account.apiBase, account.userId);
  if (!kept.ok || !kept.value || !parkedAccounts().includes(account)) return null;
  const { token, spaceId } = kept.value;
  return readSessionInbox({ ...accountServer(account), token }, spaceId);
}

export function useAccountInboxes(enabled: boolean, visible: boolean, activeSpaces: InboxSpace[]) {
  const { t } = useLingui();
  const current = currentApiBase();
  const active = useSyncExternalStore(subscribeParkedAccounts, () =>
    currentSessionAccount(current),
  );
  const parked = useSyncExternalStore(subscribeParkedAccounts, parkedAccounts);
  const showAll = useAllAccounts();
  const others = enabled && showAll ? otherAccounts(current, active, parked) : [];
  const foreground = useAppForeground();
  const switching = useAccountSwitching(current, active);
  const results = useQueries({
    queries: others.map((account) => ({
      queryKey: ["parked-inbox", account.apiBase, account.userId, account.leftAt],
      queryFn: () => loadInbox(account),
      enabled: visible && foreground,
      staleTime: 0,
      gcTime: 0,
    })),
  });
  const now = useSnoozeClock([
    ...activeSpaces.flatMap((space) => [...space.bots, ...space.groups]),
    ...results.flatMap(({ data }) => (data ? [...data.bots, ...data.groups] : [])),
  ]);
  const accountInUse = { apiBase: current, email: active?.email ?? "" };
  const accounts = [accountInUse, ...others];
  const rows: ListRow[] = [];
  others.forEach((account, index) => {
    const result = results[index];
    const key = JSON.stringify([account.apiBase, account.userId]);
    const space = result?.data;
    const shown = space ? parkedInboxChats(space, now) : [];
    const title = inboxAccountTitle(account, accounts);
    const status = space
      ? shown.length
        ? null
        : t`No chats`
      : result?.isFetching
        ? t`Loading…`
        : t`Unavailable`;
    rows.push({ type: "accountTitle", key, title, status });
    if (space)
      for (const chat of shown)
        rows.push({
          type: "accountChat",
          key: `${key}:${inboxItemKey(chat)}`,
          account,
          chat,
          spaceId: space.id,
        });
  });
  return {
    now,
    title: others.length ? inboxAccountTitle(accountInUse, accounts) : null,
    rows,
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
}: {
  title: ReturnType<typeof inboxAccountTitle>;
  status?: string | null;
}) {
  const styles = useThemedStyles(createInboxStyles);
  return (
    <Text accessibilityRole="header" style={styles.sectionHeading}>
      {title.server}
      {title.email ? <Text style={{ color: native.tertiaryLabel }}> {title.email}</Text> : null}
      {status ? <Text style={{ color: native.tertiaryLabel }}> {status}</Text> : null}
    </Text>
  );
}
