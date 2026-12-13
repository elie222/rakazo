import { useLingui } from "@lingui/react/macro";
import { botModelState } from "@rakazo/core";
import { localizeModelEntry } from "@rakazo/i18n/model-provider";
import { useLocalSearchParams, useRouter } from "expo-router";
import { ModelPickerList } from "../components/models/model-picker-list";
import { errorText } from "../lib/api/user-error";
import { openModelConnection } from "../lib/models/model-connection-request";
import { rpcQuery } from "../lib/query/query";
import { useScreenQuery } from "../lib/query/screen-query";
import { ACCOUNT_SETTINGS } from "../lib/query/settings-target";

export default function BotModelScreen() {
  const { t } = useLingui();
  const router = useRouter();
  const { botId, value = "" } = useLocalSearchParams<{ botId: string; value?: string }>();
  // A model missing from the connections is named from the selected Space's default.
  const me = useScreenQuery(rpcQuery("me"));
  const catalog = useScreenQuery(rpcQuery("models/list"));
  const credentials = useScreenQuery(rpcQuery("models/credentials"));
  // Read each render, so model names follow a change of language.
  const state =
    me.data && catalog.data && credentials.data
      ? botModelState({
          credentials: credentials.data,
          catalog: catalog.data.map(localizeModelEntry),
          me: me.data,
          modelKey: value,
        })
      : null;
  const choices = state?.choices ?? null;
  const connectChoices = state?.connectableCliProviders.map((item) => ({
    key: `connect:${item.provider}`,
    label: item.label,
    provider: item.provider,
  }));
  const failure = me.error ?? catalog.error ?? credentials.error;
  const error = failure && !choices ? errorText(failure, t`Could not load model settings`) : null;

  return (
    <ModelPickerList
      latestOnly
      choices={choices}
      connectChoices={connectChoices}
      // A bot that follows the Space default shows the default's model checked.
      selectedKey={state?.shownKey ?? value}
      error={error}
      onSelect={(item) => {
        if (item.key.startsWith("connect:") && item.provider) {
          const requestId = openModelConnection({
            provider: item.provider,
            credentialId: null,
            makeDefault: Boolean(state?.nothingConnected),
            target: ACCOUNT_SETTINGS,
          });
          router.push({ pathname: "/model-connection", params: { requestId } });
          return;
        }
        router.dismissTo({ pathname: "/bot-settings", params: { botId, model: item.key } });
      }}
    />
  );
}
