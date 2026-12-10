import { useLingui } from "@lingui/react/macro";
import type { OrganizationList } from "@rakazo/contracts";
import { useNavigation, useRouter } from "expo-router";
import { Alert } from "react-native";
import { forgetSavedServer, saveApiBase } from "../../lib/api/api-server";
import { displaySavedServer, probeApiBase } from "../../lib/api/endpoint";
import type { SavedServer } from "../../lib/api/saved-servers";
import { savedServers } from "../../lib/api/saved-servers";
import {
  ADD_SERVER,
  otherAccounts,
  REMOVE_SERVER_PREFIX,
  SERVER_ACTION_PREFIX,
  serverMenuActions,
  serverMenuEntries,
  serverMenuTarget,
} from "../../lib/api/server-menu";
import type { ParkedAccount, SignedInAccount } from "../../lib/api/server-sessions";
import { hasPerServerSession } from "../../lib/api/server-sessions";
import {
  organizationSwitchActions,
  otherOrganizationHasUnread,
} from "../../lib/spaces/organizations";
import { confirmUnsentSendLoss } from "../../lib/thread/send/unsent-send-warning";
import { useAccountSwitching } from "./account-switching";
import { InboxTitleMenu } from "./inbox-title-menu";
import { useOrganizationMenuAction } from "./organization-menu";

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
  const { switching, run, canAct, onAccountAction } = useAccountSwitching(current, account);
  const others = otherAccounts(current, account, parked);
  const title = others.length > 0 && account ? account.email : displaySavedServer(current);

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

  const remove = (apiBase: string) =>
    run(async () => {
      if (!(await forgetSavedServer(apiBase)) && navigation.isFocused())
        Alert.alert(t`Could not remove the server`);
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
        { addServer: t`Add server…`, addAccount: t`Add account…`, removeServer: t`Remove server` },
        { current: account, others, hasPerServerSession },
      )}
      onAction={(action) => {
        if (!canAct()) return;
        if (action === ADD_SERVER) {
          router.push({ pathname: "/server", params: { mode: "add" } });
          return;
        }
        if (onAccountAction(action)) return;
        if (action.startsWith(REMOVE_SERVER_PREFIX)) {
          const apiBase = action.slice(REMOVE_SERVER_PREFIX.length);
          if (apiBase !== current) void remove(apiBase);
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
