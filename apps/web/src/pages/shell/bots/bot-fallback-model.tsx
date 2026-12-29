import { useLingui } from "@lingui/react/macro";
import type { Bot, BotFallbackModel } from "@rakazo/contracts";
import { botFallbackState, parseModelOptionKey } from "@rakazo/core";
import { localizeModelEntry } from "@rakazo/i18n/model-provider";
import { useQuery } from "@tanstack/react-query";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { ChatModelPicker } from "../chat/chat-model-picker";

/** The bot's own fallback model, saved as soon as it is picked. */
export function BotFallbackModelRow({ bot, disabled }: { bot: Bot; disabled: boolean }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const details = queries.bots.get.queryOptions({ input: { botId: bot.id } });
  const saved = useQuery(details).data ?? bot;
  const credentials = useQuery(queries.models.credentials.queryOptions()).data;
  const catalog = useQuery(queries.models.list.queryOptions()).data;
  const me = useQuery(queries.me.queryOptions()).data;
  const save = useSave({
    save: (fallbackModel: BotFallbackModel | null, rpc) =>
      rpc.bots.update({ botId: bot.id, fallbackModel }),
    write: (_saved, fallbackModel, set) =>
      set(details.queryKey, (current) => (current ? { ...current, fallbackModel } : current)),
    stale: [details.queryKey, queries.bots.list.key()],
    failed: t`Could not save`,
  });
  if (!credentials || !catalog || me === undefined) return null;
  const { value, choices } = botFallbackState({
    credentials,
    catalog: catalog.map(localizeModelEntry),
    me,
    fallback: save.pending ? save.input : saved.fallbackModel,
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
