import { useLingui } from "@lingui/react/macro";
import type { LoginBotStatus } from "@rakazo/contracts";
import { useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { Alert } from "react-native";
import { rpc } from "../../lib/api/api";
import { errorText } from "../../lib/api/user-error";
import { dateLocaleForUi } from "../../lib/i18n/i18n";
import { SettingsGroup, SettingsRow } from "../settings/settings-group";

/**
 * Bot settings → Make this a login bot: the only kind of bot a credential provider fills on
 * while its strict fills are on. Shown only where the deployment names a provider for this person.
 */
export function LoginBotGroup({ botId }: { botId: string }) {
  const { t } = useLingui();
  const [loginBot, setLoginBot] = useState<LoginBotStatus | null>(null);
  const [busy, setBusy] = useState(false);

  useFocusEffect(
    useCallback(() => {
      let current = true;
      // A server or screen without these procedures shows nothing of them.
      void rpc("credentialProviders/status")
        .then((status) => {
          if (!status?.available) return null;
          return rpc("credentialProviders/loginBot", { botId });
        })
        .then((next) => {
          if (current) setLoginBot(next?.botId === botId ? next : null);
        })
        .catch(() => {
          if (current) setLoginBot(null);
        });
      return () => {
        current = false;
      };
    }, [botId]),
  );

  if (!loginBot) return null;

  function make() {
    setBusy(true);
    rpc("credentialProviders/makeLoginBot", { botId })
      .then(setLoginBot, (err: unknown) => Alert.alert(errorText(err)))
      .finally(() => setBusy(false));
  }

  const since = loginBot.at
    ? new Date(loginBot.at).toLocaleDateString(dateLocaleForUi(), {
        month: "short",
        day: "numeric",
      })
    : "";
  return (
    <SettingsGroup
      label={t`Login bot`}
      footer={
        loginBot.attested
          ? undefined
          : t`Needs its own Private computer in a Space you don't share, and no run in progress.`
      }
    >
      {loginBot.attested ? (
        <SettingsRow key="state" title={t`Login bot`} value={t`On since ${since}`} />
      ) : (
        <SettingsRow
          key="make"
          accessibilityRole="button"
          tinted
          disabled={busy}
          title={t`Make this a login bot`}
          onPress={() =>
            Alert.alert(
              t`Make this a login bot`,
              t`This turns off its shell, file-writing, desktop and image tools, and deletes the files on its computer. Credential providers then fill logins on it.`,
              [
                { text: t`Cancel`, style: "cancel" },
                { text: t`Make this a login bot`, style: "destructive", onPress: make },
              ],
            )
          }
        />
      )}
    </SettingsGroup>
  );
}
