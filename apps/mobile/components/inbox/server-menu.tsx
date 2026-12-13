import { useLingui } from "@lingui/react/macro";
import { useNavigation } from "expo-router";
import type { ReactNode } from "react";
import { Alert } from "react-native";
import { forgetSavedServer, saveApiBase } from "../../lib/api/api-server";
import { probeApiBase } from "../../lib/api/endpoint";
import type { SavedServer } from "../../lib/api/saved-servers";
import { savedServers } from "../../lib/api/saved-servers";
import {
  ADD_SERVER,
  REMOVE_SERVER_PREFIX,
  SERVER_ACTION_PREFIX,
  serverMenuActions,
  serverMenuEntries,
  serverMenuTarget,
} from "../../lib/api/server-menu";
import { confirmUnsentSendLoss } from "../../lib/thread/send/unsent-send-warning";
import { RowMenu } from "../ui/row-menu";
import type { useAccountSwitching } from "./account-switching";

type SwitchLock = Pick<ReturnType<typeof useAccountSwitching>, "run" | "canAct">;

/** Wraps the Account screen's server row: switches, adds or removes saved servers. */
export function ServerRowMenu({
  current,
  servers,
  switchLock,
  disabled = false,
  onAddServer,
  onSwitched,
  children,
}: {
  current: string;
  servers: readonly SavedServer[];
  switchLock: SwitchLock;
  disabled?: boolean;
  onAddServer: () => void;
  onSwitched?: () => void;
  children: ReactNode;
}) {
  const { t } = useLingui();
  const navigation = useNavigation();

  const switchTo = (target: SavedServer) =>
    switchLock.run(async (stillCurrent) => {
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
      if (!navigation.isFocused()) return;
      if (saved.ok) onSwitched?.();
      else Alert.alert(t`Could not switch servers`, saved.error);
    });

  // Under the same lock as switching, so a switch cannot restore a session this is signing out.
  const remove = (apiBase: string) =>
    switchLock.run(async (stillCurrent) => {
      if (!stillCurrent()) return;
      const outcome = await forgetSavedServer(apiBase);
      if (outcome === "removed" || !navigation.isFocused()) return;
      Alert.alert(
        t`Could not remove the server`,
        outcome === "signedOut"
          ? t`You were signed out of it, so using it again needs a new sign-in. Try removing it again.`
          : undefined,
      );
    });

  return (
    <RowMenu
      actions={serverMenuActions(current, serverMenuEntries(current, servers), {
        addServer: t`Add server…`,
        removeServer: t`Remove server`,
      })}
      onAction={(action) => {
        if (disabled || !switchLock.canAct()) return;
        if (action === ADD_SERVER) {
          onAddServer();
          return;
        }
        if (action.startsWith(REMOVE_SERVER_PREFIX)) {
          const apiBase = action.slice(REMOVE_SERVER_PREFIX.length);
          if (apiBase !== current) void remove(apiBase);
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
