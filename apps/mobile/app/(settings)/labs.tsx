import { useLingui } from "@lingui/react/macro";
import type { LabFeature } from "@rakazo/contracts";
import { parseLabs, withLab } from "@rakazo/contracts";
import { labCopy } from "@rakazo/i18n/workspace-apps";
import { Alert } from "react-native";
import { SettingsGroup, SettingsSwitch } from "../../components/settings/settings-group";
import { SettingsScreen } from "../../components/settings/settings-screen";
import { errorText } from "../../lib/api/user-error";
import { accountRpcQuery, queryClient, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { ACCOUNT_SETTINGS } from "../../lib/query/settings-target";

export default function Labs() {
  const { t } = useLingui();
  const copy = labCopy();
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
              detail={copy[feature].description}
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
