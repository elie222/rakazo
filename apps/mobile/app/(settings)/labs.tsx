import { useLingui } from "@lingui/react/macro";
import type { LabFeature } from "@rakazo/contracts";
import { parseLabs, withLab } from "@rakazo/contracts";
import { Alert } from "react-native";
import { SettingsGroup, SettingsSwitch } from "../../components/settings/settings-group";
import { SettingsScreen } from "../../components/settings/settings-screen";
import { errorText } from "../../lib/api/user-error";
import { accountRpcQuery, queryClient, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { ACCOUNT_SETTINGS } from "../../lib/query/settings-target";

export default function Labs() {
  const { t } = useLingui();
  const copy: Record<LabFeature, { title: string; detail: string }> = {
    mail: {
      title: t`Mail`,
      detail: t`Read, reply to, and approve your bots' email conversations`,
    },
    calendar: {
      title: t`Calendar`,
      detail: t`A unified calendar of dated records, routines, and meetings`,
    },
    board: {
      title: t`Tasks`,
      detail: t`A shared task list and kanban board your bots can work on`,
    },
    collections: {
      title: t`CRM`,
      detail: t`Track contacts, deals, projects, and custom lists your bots keep up to date`,
    },
    projects: {
      title: t`Projects`,
      detail: t`Isolated development workspaces with plans, diffs, and checks. Available on web and desktop.`,
    },
    brief_updates: {
      title: t`Short texts`,
      detail: t`A bot setting to reply in a few short messages, like texting, with its working kept out of the chat`,
    },
  };
  const meRead = accountRpcQuery("me");
  const me = useScreenQuery(meRead).data;
  const change = useSave({
    target: ACCOUNT_SETTINGS,
    save: async (
      input: { feature: LabFeature; enabled: boolean; optimistic: LabFeature[] },
      send,
    ) => {
      // The answer is the account as saved, so the switch keeps it if the read after it fails.
      queryClient.setQueryData(
        meRead.queryKey,
        await send("preferences/update", {
          labToggle: { feature: input.feature, enabled: input.enabled },
        }),
      );
    },
    stale: [meRead.queryKey],
    onFailed: (cause) => Alert.alert(t`Labs`, errorText(cause, t`Could not save`)),
  });
  // The switch shows the change being saved until the read after it is back.
  const labs = change.pending && change.input ? change.input.optimistic : me?.labs;
  const available = parseLabs(me?.labsAvailable);

  function toggle(feature: LabFeature, enabled: boolean) {
    if (labs) change.run({ feature, enabled, optimistic: withLab(labs, feature, enabled) });
  }

  return (
    <SettingsScreen>
      {labs && available.length > 0 ? (
        <SettingsGroup>
          {available.map((feature) => (
            <SettingsSwitch
              key={feature}
              label={copy[feature].title}
              detail={copy[feature].detail}
              value={labs.includes(feature)}
              disabled={change.pending}
              onChange={(enabled) => toggle(feature, enabled)}
            />
          ))}
        </SettingsGroup>
      ) : null}
    </SettingsScreen>
  );
}
