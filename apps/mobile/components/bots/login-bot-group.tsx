import { useLingui } from "@lingui/react/macro";
import { hasLab } from "@rakazo/contracts";
import { Alert } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { dateLocaleForUi } from "../../lib/i18n/i18n";
import { accountRpcQuery, rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { SettingsGroup, SettingsRow } from "../settings/settings-group";

/**
 * Bot settings → Make this a login bot: the only kind of bot a credential provider fills on, or
 * texted codes are typed for. Shown where the deployment names a provider for this person, or
 * where they turned on Texted codes in Labs.
 */
export function LoginBotGroup({ botId }: { botId: string }) {
  const { t } = useLingui();
  // A server without these procedures shows nothing of them.
  const status = useScreenQuery(accountRpcQuery("credentialProviders/status")).data;
  const me = useScreenQuery(accountRpcQuery("me")).data;
  const providers = status?.available === true;
  const available = providers || hasLab(me?.labs, "texted_codes");
  const read = rpcQuery("credentialProviders/loginBot", { botId });
  const loginBot = useScreenQuery(read, { enabled: available }).data;
  const make = useSave({
    save: (_, send) => send("credentialProviders/makeLoginBot", { botId }),
    stale: [read.queryKey],
    onFailed: (error) => Alert.alert(errorText(error)),
  });

  if (!available || loginBot?.botId !== botId) return null;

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
          disabled={make.pending}
          title={t`Make this a login bot`}
          onPress={() =>
            Alert.alert(
              t`Make this a login bot`,
              providers
                ? t`This turns off its shell, file-writing, desktop and image tools, and deletes the files on its computer. Credential providers then fill logins on it.`
                : t`This turns off its shell, file-writing, desktop and image tools, and deletes the files on its computer. Texted codes are then typed for it.`,
              [
                { text: t`Cancel`, style: "cancel" },
                {
                  text: t`Make this a login bot`,
                  style: "destructive",
                  onPress: () => make.run(),
                },
              ],
            )
          }
        />
      )}
    </SettingsGroup>
  );
}
