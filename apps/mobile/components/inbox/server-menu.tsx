import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { OrganizationList } from "@rakazo/contracts";
import { MAX_SIGNED_IN_ACCOUNTS } from "@rakazo/contracts";
import { useNavigation, useRouter } from "expo-router";
import { useRef, useState } from "react";
import { Alert } from "react-native";
import { currentApiBase } from "../../lib/api/api";
import { revokeServerSession, saveApiBase, switchAccount } from "../../lib/api/api-server";
import { displaySavedServer, probeApiBase } from "../../lib/api/endpoint";
import type { SavedServer } from "../../lib/api/saved-servers";
import { savedServers } from "../../lib/api/saved-servers";
import { serverHeaders } from "../../lib/api/server-headers";
import {
  ACCOUNT_ACTION_PREFIX,
  ADD_ACCOUNT,
  ADD_SERVER,
  accountFromAction,
  accountTitle,
  accountToDropForNew,
  otherAccounts,
  SERVER_ACTION_PREFIX,
  serverMenuActions,
  serverMenuEntries,
  serverMenuTarget,
} from "../../lib/api/server-menu";
import type { ParkedAccount, SignedInAccount } from "../../lib/api/server-sessions";
import { parkedAccounts } from "../../lib/api/server-sessions";
import { currentSessionGeneration } from "../../lib/api/session";
import { replaceWithSignIn } from "../../lib/auth/auth-routing";
import {
  organizationSwitchActions,
  organizationSwitchEpoch,
  otherOrganizationHasUnread,
} from "../../lib/spaces/organizations";
import { confirmUnsentSendLoss } from "../../lib/thread/send/unsent-send-warning";
import { InboxTitleMenu } from "./inbox-title-menu";
import { useOrganizationMenuAction } from "./organization-menu";

function confirmDrop(account: ParkedAccount, t: ReturnType<typeof useLingui>["t"]) {
  const name = accountTitle(account);
  return new Promise<boolean>((resolve) => {
    Alert.alert(
      t`Sign out of ${name}?`,
      t`This device keeps up to ${ph({ max: MAX_SIGNED_IN_ACCOUNTS })} accounts signed in. Adding another signs out of the one used longest ago.`,
      [
        { text: t`Cancel`, style: "cancel", onPress: () => resolve(false) },
        { text: t`Sign out`, style: "destructive", onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}

export function ServerTitleMenu({
  current,
  servers,
  account,
  parked,
  organizations,
}: {
  current: string;
  servers: readonly SavedServer[];
  /** The account in use, once the server has reported it. */
  account: SignedInAccount | undefined;
  parked: readonly ParkedAccount[];
  organizations: OrganizationList | undefined;
}) {
  const { t } = useLingui();
  const navigation = useNavigation();
  const router = useRouter();
  const onOrganization = useOrganizationMenuAction(organizations);
  const [switching, setSwitching] = useState(false);
  const busy = useRef(false);
  const others = otherAccounts(current, account, parked);
  const title = others.length > 0 && account ? account.email : displaySavedServer(current);

  /** Runs one switch at a time, while this inbox still shows the session it started from. */
  async function run(work: (stillCurrent: () => boolean) => Promise<void>) {
    const generation = currentSessionGeneration();
    const organizationEpoch = organizationSwitchEpoch();
    const stillCurrent = () =>
      navigation.isFocused() &&
      currentApiBase() === current &&
      currentSessionGeneration() === generation &&
      organizationSwitchEpoch() === organizationEpoch;
    busy.current = true;
    setSwitching(true);
    try {
      await work(stillCurrent);
    } finally {
      busy.current = false;
      setSwitching(false);
    }
  }

  const switchTo = (target: SavedServer) =>
    run(async (stillCurrent) => {
      const listed = () =>
        stillCurrent() && serverMenuTarget(target.apiBase, savedServers()) === target;
      const probed = await probeApiBase(target.apiBase, fetch, target.headers);
      if (!listed()) return;
      if (!probed.ok) {
        Alert.alert(t`Could not switch servers`, probed.error);
        return;
      }
      if (!(await confirmUnsentSendLoss("server-switch")) || !listed()) return;
      const saved = await saveApiBase(probed.url, target.headers);
      if (!saved.ok && navigation.isFocused())
        Alert.alert(t`Could not switch servers`, saved.error);
    });

  const switchToAccount = (target: ParkedAccount) =>
    run(async (stillCurrent) => {
      const listed = () => stillCurrent() && parkedAccounts().includes(target);
      const sameServer = target.apiBase === current;
      const server = sameServer
        ? { apiBase: current, headers: serverHeaders(current) }
        : serverMenuTarget(target.apiBase, savedServers());
      if (!server) return;
      if (!sameServer) {
        const probed = await probeApiBase(server.apiBase, fetch, server.headers);
        if (!listed()) return;
        if (!probed.ok) {
          Alert.alert(t`Could not switch accounts`, probed.error);
          return;
        }
      }
      if (!(await confirmUnsentSendLoss("account-switch")) || !listed()) return;
      const switched = await switchAccount(server, target.userId);
      if (!switched.ok && navigation.isFocused())
        Alert.alert(t`Could not switch accounts`, switched.error);
    });

  const addAccount = () =>
    run(async (stillCurrent) => {
      const dropping = accountToDropForNew(otherAccounts(current, account, parkedAccounts()));
      if (dropping) {
        if (!(await confirmDrop(dropping, t)) || !stillCurrent()) return;
        const headers =
          dropping.apiBase === current
            ? serverHeaders(current)
            : (serverMenuTarget(dropping.apiBase, savedServers())?.headers ?? {});
        if (!(await revokeServerSession(dropping.apiBase, headers, dropping.userId))) {
          Alert.alert(t`Could not add an account`, t`Try again.`);
          return;
        }
      }
      if (!(await confirmUnsentSendLoss("account-switch")) || !stillCurrent()) return;
      const parked = await switchAccount(
        { apiBase: current, headers: serverHeaders(current) },
        null,
      );
      if (!parked.ok) {
        if (navigation.isFocused()) Alert.alert(t`Could not add an account`, parked.error);
        return;
      }
      replaceWithSignIn();
    });

  const unread = otherOrganizationHasUnread(organizations);
  return (
    <InboxTitleMenu
      title={title}
      label={
        others.length > 0
          ? unread
            ? t`Account: ${title}, unread chats in another organization`
            : t`Account: ${title}`
          : unread
            ? t`Server: ${title}, unread chats in another organization`
            : t`Server: ${title}`
      }
      unread={unread}
      hint={t`Switch accounts or servers`}
      testID="server-menu"
      busy={switching}
      actions={serverMenuActions(
        current,
        serverMenuEntries(current, servers),
        organizationSwitchActions(organizations),
        { addServer: t`Add server…`, addAccount: t`Add account…` },
        { current: account, others },
      )}
      onAction={(action) => {
        if (busy.current || !navigation.isFocused() || currentApiBase() !== current) return;
        if (action === ADD_SERVER) {
          router.push({ pathname: "/server", params: { mode: "add" } });
          return;
        }
        if (action === ADD_ACCOUNT) {
          void addAccount();
          return;
        }
        if (action.startsWith(ACCOUNT_ACTION_PREFIX)) {
          const target = accountFromAction(action, parkedAccounts());
          if (target) void switchToAccount(target);
          return;
        }
        if (!action.startsWith(SERVER_ACTION_PREFIX)) {
          onOrganization(action);
          return;
        }
        const apiBase = action.slice(SERVER_ACTION_PREFIX.length);
        const target = serverMenuTarget(apiBase, savedServers());
        if (target && apiBase !== current) void switchTo(target);
      }}
    />
  );
}
