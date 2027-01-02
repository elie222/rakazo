import { useLingui } from "@lingui/react/macro";
import { botModelState } from "@rakazo/core";
import { localizeModelEntry } from "@rakazo/i18n/model-provider";
import { useLocalSearchParams, useRouter } from "expo-router";
import { View } from "react-native";
import { ModelPickerList } from "../components/models/model-picker-list";
import { SettingsGroup, SettingsRow } from "../components/settings/settings-group";
import { errorText } from "../lib/api/user-error";
import { connectableCliChoices, connectableCliHref } from "../lib/models/model-connection-request";
import { rpcQuery } from "../lib/query/query";
import { useScreenQuery } from "../lib/query/screen-query";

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
  const connectChoices = connectableCliChoices(state?.connectableCliProviders);
  const failure = me.error ?? catalog.error ?? credentials.error;
  const error = failure && !choices ? errorText(failure, t`Could not load model settings`) : null;
  const connectable = Boolean(state?.nothingConnected);

  return (
    <ModelPickerList
      latestOnly
      choices={choices}
      connectChoices={connectChoices}
      // A bot that follows the Space default shows the default's model checked.
      selectedKey={state?.shownKey ?? value}
      error={error}
      onSelect={(item) => {
        const href = connectableCliHref(item, {
          needsModel: me.data?.needsModel || me.data?.starterCredits,
          credentialCount: credentials.data?.length ?? 0,
        });
        if (href) {
          router.push(href);
          return;
        }
        router.dismissTo({ pathname: "/bot-settings", params: { botId, model: item.key } });
      }}
      header={
        connectable ? (
          <View style={{ marginBottom: 20 }}>
            <SettingsGroup>
              <SettingsRow
                accessibilityRole="button"
                chevron="right"
                onPress={() => router.push("/models")}
                title={t`Connect a model`}
              />
            </SettingsGroup>
          </View>
        ) : undefined
      }
      footer={
        state && !connectable ? (
          <SettingsGroup>
            <SettingsRow
              accessibilityRole="button"
              chevron="right"
              onPress={() => router.push("/models")}
              title={t`Add provider`}
            />
          </SettingsGroup>
        ) : undefined
      }
    />
  );
}
