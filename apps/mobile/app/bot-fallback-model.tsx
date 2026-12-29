import { useLingui } from "@lingui/react/macro";
import type { BotFallbackModel } from "@rakazo/contracts";
import { parseModelOptionKey } from "@rakazo/core";
import { useLocalSearchParams, useRouter } from "expo-router";
import { Alert } from "react-native";
import { ModelPickerList } from "../components/models/model-picker-list";
import { errorText } from "../lib/api/user-error";
import { useBotFallback } from "../lib/bots/bot-fallback";
import { botReadsIn } from "../lib/bots/bot-setting";
import { rpcQuery, useSave } from "../lib/query/query";
import { useScreenQuery } from "../lib/query/screen-query";

/** A bot's own fallback model, saved as soon as it is picked. */
export default function BotFallbackModelScreen() {
  const { t } = useLingui();
  const router = useRouter();
  const { botId } = useLocalSearchParams<{ botId: string }>();
  const bot = useScreenQuery(rpcQuery("bots/get", { botId }));
  const { state, error } = useBotFallback(bot.data);
  const save = useSave({
    save: async (fallbackModel: BotFallbackModel | null, send) => {
      const reads = botReadsIn(botId);
      await send("bots/update", { botId, fallbackModel });
      reads.patch({ fallbackModel });
    },
    onSaved: () => router.back(),
    onFailed: (failure) => Alert.alert(errorText(failure, t`Could not change the model`)),
    closesScreen: true,
  });
  const failure = bot.error ?? error;
  return (
    <ModelPickerList
      latestOnly
      choices={state?.choices ?? null}
      selectedKey={state?.value ?? ""}
      error={failure && !state ? errorText(failure, t`Could not load model settings`) : null}
      onSelect={(choice) => {
        if (!save.pending) save.run(parseModelOptionKey(choice.key));
      }}
    />
  );
}
