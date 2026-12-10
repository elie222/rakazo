import { useLingui } from "@lingui/react/macro";
import { useNavigation } from "expo-router";
import type { ReactNode } from "react";
import { useRef } from "react";
import { Alert } from "react-native";
import { currentApiBase } from "../../lib/api/api";
import { saveApiBase } from "../../lib/api/api-server";
import { probeApiBase } from "../../lib/api/endpoint";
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
import { organizationSwitchEpoch } from "../../lib/spaces/organizations";
import { confirmUnsentSendLoss } from "../../lib/thread/send/unsent-send-warning";
import { RowMenu } from "../ui/row-menu";

/** Wraps the Account screen's server row: switches saved servers or adds a custom server. */
export function ServerRowMenu({
  current,
  servers,
  disabled = false,
  onAddServer,
  onSwitched,
  children,
}: {
  current: string;
  servers: readonly SavedServer[];
  disabled?: boolean;
  onAddServer: () => void;
  onSwitched?: () => void;
  children: ReactNode;
}) {
  const { t } = useLingui();
  const navigation = useNavigation();
  const busy = useRef(false);

  const switchTo = async (target: SavedServer) => {
    const generation = currentSessionGeneration();
    const organizationEpoch = organizationSwitchEpoch();
    const stillCurrent = () =>
      navigation.isFocused() &&
      currentApiBase() === current &&
      currentSessionGeneration() === generation &&
      organizationSwitchEpoch() === organizationEpoch;
    busy.current = true;
    try {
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
      if (saved.ok) onSwitched?.();
      else if (navigation.isFocused()) Alert.alert(t`Could not switch servers`, saved.error);
    } finally {
      busy.current = false;
    }
  };

  return (
    <RowMenu
      actions={serverMenuActions(current, serverMenuEntries(current, servers), {
        addServer: t`Add server…`,
      })}
      onAction={(action) => {
        if (disabled || busy.current) return;
        if (action === ADD_SERVER) {
          onAddServer();
          return;
        }
        if (!action.startsWith(SERVER_ACTION_PREFIX)) return;
        const apiBase = action.slice(SERVER_ACTION_PREFIX.length);
        const target = serverMenuTarget(apiBase, savedServers());
        if (target && apiBase !== current) void switchTo(target);
      }}
    >
      {children}
    </RowMenu>
  );
}
