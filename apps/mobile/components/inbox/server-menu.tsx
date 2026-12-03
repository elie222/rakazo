import { useLingui } from "@lingui/react/macro";
import type { OrganizationList } from "@rakazo/contracts";
import { useNavigation, useRouter } from "expo-router";
import { useRef, useState } from "react";
import { Alert } from "react-native";
import { currentApiBase } from "../../lib/api/api";
import { saveApiBase } from "../../lib/api/api-server";
import { displaySavedServer, probeApiBase } from "../../lib/api/endpoint";
import type { SavedServer } from "../../lib/api/saved-servers";
import { savedServers } from "../../lib/api/saved-servers";
import {
  ADD_SERVER,
  SERVER_ACTION_PREFIX,
  serverMenuActions,
  serverMenuEntries,
  serverMenuTarget,
} from "../../lib/api/server-menu";
import { currentSessionGeneration } from "../../lib/api/session";
import {
  organizationSwitchActions,
  organizationSwitchEpoch,
  otherOrganizationHasUnread,
} from "../../lib/spaces/organizations";
import { confirmUnsentSendLoss } from "../../lib/thread/send/unsent-send-warning";
import { InboxTitleMenu } from "./inbox-title-menu";
import { useOrganizationMenuAction } from "./organization-menu";

export function ServerTitleMenu({
  current,
  servers,
  organizations,
}: {
  current: string;
  servers: readonly SavedServer[];
  organizations: OrganizationList | undefined;
}) {
  const { t } = useLingui();
  const navigation = useNavigation();
  const router = useRouter();
  const onOrganization = useOrganizationMenuAction(organizations);
  const [switching, setSwitching] = useState(false);
  const busy = useRef(false);
  const title = displaySavedServer(current);

  async function switchTo(target: SavedServer) {
    const generation = currentSessionGeneration();
    const organizationEpoch = organizationSwitchEpoch();
    const stillCurrent = () =>
      navigation.isFocused() &&
      currentApiBase() === current &&
      currentSessionGeneration() === generation &&
      organizationSwitchEpoch() === organizationEpoch &&
      serverMenuTarget(target.apiBase, savedServers()) === target;
    busy.current = true;
    setSwitching(true);
    try {
      const probed = await probeApiBase(target.apiBase, fetch, target.headers);
      if (!stillCurrent()) return;
      if (!probed.ok) {
        Alert.alert(t`Could not switch servers`, probed.error);
        return;
      }
      if (!(await confirmUnsentSendLoss("server-switch")) || !stillCurrent()) return;
      const saved = await saveApiBase(probed.url, target.headers);
      if (!saved.ok && navigation.isFocused())
        Alert.alert(t`Could not switch servers`, saved.error);
    } finally {
      busy.current = false;
      setSwitching(false);
    }
  }

  const unread = otherOrganizationHasUnread(organizations);
  return (
    <InboxTitleMenu
      title={title}
      label={
        unread ? t`Server: ${title}, unread chats in another organization` : t`Server: ${title}`
      }
      unread={unread}
      hint={t`Switch servers`}
      testID="server-menu"
      busy={switching}
      actions={serverMenuActions(
        current,
        serverMenuEntries(current, servers),
        organizationSwitchActions(organizations),
        t`Add server…`,
      )}
      onAction={(action) => {
        if (busy.current || !navigation.isFocused() || currentApiBase() !== current) return;
        if (action === ADD_SERVER) {
          router.push({ pathname: "/server", params: { mode: "add" } });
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
