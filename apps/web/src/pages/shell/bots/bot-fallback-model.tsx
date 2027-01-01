import { useLingui } from "@lingui/react/macro";
import type { Bot, BotFallbackModel } from "@rakazo/contracts";
import { botFallbackState, parseModelOptionKey } from "@rakazo/core";
import { localizeModelEntry } from "@rakazo/i18n/model-provider";
import { useQuery } from "@tanstack/react-query";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { ChatModelPicker } from "../chat/chat-model-picker";

/** The bot's own fallback model, saved as soon as it is picked. */
export function BotFallbackModelRow({
  bot,
  disabled,
  onSave,
}: {
  bot: Bot;
  disabled: boolean;
  /** Saves the bot and updates the roster, where `bot` comes from. */
  onSave: (patch: { fallbackModel: BotFallbackModel | null }) => Promise<unknown>;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const credentials = useQuery(queries.models.credentials.queryOptions()).data;
  const catalog = useQuery(queries.models.list.queryOptions()).data;
  const me = useQuery(queries.me.queryOptions()).data;
  const save = useSave({
    save: (fallbackModel: BotFallbackModel | null) => onSave({ fallbackModel }),
    failed: t`Could not save`,
  });
  if (!credentials || !catalog || me === undefined) return null;
  const { value, choices } = botFallbackState({
    credentials,
    catalog: catalog.map(localizeModelEntry),
    me,
    fallback: save.pending ? save.input : bot.fallbackModel,
    defaultLabel: t`Default`,
  });
  return (
    <ChatModelPicker
      label={t`Fallback model`}
      choices={choices}
      value={value}
      onChange={(key) => {
        if (key !== value) save.run(parseModelOptionKey(key));
      }}
      disabled={disabled || save.pending}
    />
  );
}
