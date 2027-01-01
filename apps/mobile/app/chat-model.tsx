import { useLingui } from "@lingui/react/macro";
import type { ThinkingLevel } from "@rakazo/contracts";
import { botModelKey, botModelPick, botModelState, hasWarmPromptCache } from "@rakazo/core";
import { localizeModelEntry } from "@rakazo/i18n/model-provider";
import { thinkingLevelLabel } from "@rakazo/i18n/thinking-level";
import { useLocalSearchParams, useRouter } from "expo-router";
import { Alert, View } from "react-native";
import { ModelPickerList } from "../components/models/model-picker-list";
import { SettingsGroup, SettingsRow } from "../components/settings/settings-group";
import { MenuPicker } from "../components/ui/menu-picker";
import { errorText } from "../lib/api/user-error";
import { connectableCliChoices, connectableCliHref } from "../lib/models/model-connection-request";
import { rpcQuery, useSave } from "../lib/query/query";
import { useScreenQuery } from "../lib/query/screen-query";

/** A chat's model and thinking, opened from the composer; each change saves at once. */
export default function ChatModelScreen() {
  const { t } = useLingui();
  const router = useRouter();
  const { botId, lastReplyAt } = useLocalSearchParams<{ botId: string; lastReplyAt?: string }>();
  const botRead = rpcQuery("bots/get", { botId });
  const bot = useScreenQuery(botRead);
  const me = useScreenQuery(rpcQuery("me"));
  const catalog = useScreenQuery(rpcQuery("models/list"));
  const credentials = useScreenQuery(rpcQuery("models/credentials"));
  const save = useSave({
    // A model pick also resets thinking unless restoring a previous model; a thinking pick sends only the level.
    save: (
      patch: {
        modelKey?: string;
        thinkingLevel: ThinkingLevel | null;
        undo?: { modelKey: string; thinkingLevel: ThinkingLevel | null };
      },
      send,
    ) =>
      send("bots/update", {
        botId,
        ...(patch.modelKey === undefined
          ? { thinkingLevel: patch.thinkingLevel }
          : { ...botModelPick(patch.modelKey), thinkingLevel: patch.thinkingLevel }),
      }),
    // The chat's chip and the bot's settings read the bot again.
    stale: [botRead.queryKey],
    onSaved: (_updated, patch) => {
      const restore = patch.undo;
      if (!restore) return;
      Alert.alert(
        t`Prompt cache reset`,
        t`Switching models means the next reply may take longer and use more tokens.`,
        [
          {
            text: t`Undo`,
            onPress: () =>
              save.run({ modelKey: restore.modelKey, thinkingLevel: restore.thinkingLevel }),
          },
          { text: t`OK`, style: "cancel" },
        ],
      );
    },
    onFailed: (error) => Alert.alert(errorText(error, t`Could not change the model`)),
  });

  const ready = bot.data && me.data && catalog.data && credentials.data;
  const savedKey = bot.data ? botModelKey(bot.data) : "";
  const pendingKey = save.pending ? save.input?.modelKey : undefined;
  const state = ready
    ? botModelState({
        credentials: credentials.data,
        catalog: catalog.data.map(localizeModelEntry),
        me: me.data,
        modelKey: pendingKey ?? savedKey,
      })
    : null;
  const choices = state?.choices ?? null;
  const connectChoices = connectableCliChoices(state?.connectableCliProviders);
  // The level in use: the saved one, or the model's default while none is saved.
  const thinking =
    (save.pending ? save.input?.thinkingLevel : bot.data?.thinkingLevel) ??
    state?.defaultThinkingLevel;
  const failure = bot.error ?? me.error ?? catalog.error ?? credentials.error;
  // With no provider connected there is nothing to switch to, so the sheet offers a connection.
  const connectable = Boolean(state?.nothingConnected);
  const cacheWarm = hasWarmPromptCache(lastReplyAt, state?.selectedProvider);

  return (
    <ModelPickerList
      latestOnly
      choices={choices}
      connectChoices={connectChoices}
      selectedKey={state?.shownKey ?? ""}
      error={failure && !choices ? errorText(failure, t`Could not load model settings`) : null}
      onSelect={(choice) => {
        const href = connectableCliHref(choice, {
          needsModel: me.data?.needsModel || me.data?.starterCredits,
          credentialCount: credentials.data?.length ?? 0,
        });
        if (href) {
          router.push(href);
          return;
        }
        const modelKey = state?.pickedModelKey(choice.key);
        if (modelKey === undefined) return;
        // A new model starts on its own default thinking, as it does from the bot's settings.
        save.run({
          modelKey,
          thinkingLevel: null,
          undo: cacheWarm
            ? {
                modelKey: savedKey,
                thinkingLevel:
                  (bot.data?.thinkingLevel as ThinkingLevel | null | undefined) ?? null,
              }
            : undefined,
        });
      }}
      header={
        state?.thinkingLevels.length || connectable ? (
          <View style={{ marginBottom: 20, gap: 20 }}>
            {state?.thinkingLevels.length ? (
              <SettingsGroup label={t`Thinking`}>
                <MenuPicker
                  label={t`Thinking`}
                  showLabel={false}
                  disabled={save.pending}
                  choices={state.thinkingLevels.map((level) => ({
                    key: level,
                    label: thinkingLevelLabel(level),
                  }))}
                  value={thinking ?? ""}
                  onChange={(level) =>
                    save.run({ thinkingLevel: state.savedThinkingLevel(level as ThinkingLevel) })
                  }
                />
              </SettingsGroup>
            ) : null}
            {connectable ? (
              <SettingsGroup>
                <SettingsRow
                  accessibilityRole="button"
                  chevron="right"
                  onPress={() => router.push("/models")}
                  title={t`Connect a model`}
                />
              </SettingsGroup>
            ) : null}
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
