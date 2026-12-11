import { useLingui } from "@lingui/react/macro";
import type { Bot } from "@rakazo/contracts";
import { useRouter } from "expo-router";
import {
  composerDraftScope,
  readComposerDraft,
  writeComposerDraft,
} from "../../lib/composer/composer-draft";
import { presentMessageActionSheet } from "../../lib/messages/message-action-sheet";
import { useResolvedAppearance } from "../../lib/native/native";
import { accountRpcQuery, rpcQuery } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { NativeActionButton } from "../native/native-action-button";

/**
 * Opens a bot thread with a starter prompt in its composer, letting the user
 * pick a bot when the space has more than one.
 */
export function AskBotButton({ prompt, label }: { prompt: string; label?: string }) {
  const { t } = useLingui();
  const router = useRouter();
  const colorScheme = useResolvedAppearance();
  const botsQuery = useScreenQuery(rpcQuery("bots/list"), { onForeground: false });
  const meQuery = useScreenQuery(accountRpcQuery("me"), { onForeground: false });
  const userId = meQuery.data?.userId;
  const activeBots = (botsQuery.data ?? []).filter((bot) => !bot.archivedAt);
  if (!userId || activeBots.length === 0) return null;

  function openBot(bot: Bot) {
    const scope = composerDraftScope(userId!, bot.id, undefined, bot.threadId);
    if (scope) {
      const existing = readComposerDraft(scope);
      const nextText = existing?.text.trim() ? `${existing.text} ${prompt}` : prompt;
      writeComposerDraft(scope, nextText, existing?.bindings ?? []);
    }
    router.push({ pathname: "/thread", params: { botId: bot.id } });
  }

  function handlePress() {
    if (activeBots.length === 1) {
      openBot(activeBots[0]!);
      return;
    }
    presentMessageActionSheet({
      title: t`Choose a bot`,
      cancel: t`Cancel`,
      more: t`More`,
      colorScheme,
      actions: activeBots.map((bot) => ({
        text: bot.name,
        onPress: () => openBot(bot),
      })),
    });
  }

  return (
    <NativeActionButton
      label={label ?? t`Ask a bot`}
      fill={false}
      prominence="secondary"
      onPress={handlePress}
    />
  );
}
