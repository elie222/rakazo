import { useLingui } from "@lingui/react/macro";
import { useRouter } from "expo-router";
import { useBotFallback } from "../../lib/bots/bot-fallback";
import { MenuPicker } from "../ui/menu-picker";

/** Names the bot's fallback model and opens the list that changes it. */
export function BotFallbackModelRow({ botId, disabled }: { botId: string; disabled: boolean }) {
  const { t } = useLingui();
  const router = useRouter();
  const { state } = useBotFallback(botId);
  if (!state) return null;
  return (
    <MenuPicker
      label={t`Fallback model`}
      choices={state.choices}
      value={state.value}
      onChange={() => undefined}
      onPress={() => router.push({ pathname: "/bot-fallback-model", params: { botId } })}
      disabled={disabled}
    />
  );
}
