import { useLingui } from "@lingui/react/macro";
import { botFallbackState, refreshQueriesAfterSignal } from "@rakazo/core";
import { localizeModelEntry } from "@rakazo/i18n/model-provider";
import { useRosterSignals } from "../api/roster-signals";
import { queryClient, rpcQuery } from "../query/query";
import { useScreenQuery } from "../query/screen-query";

/**
 * A bot's fallback model with the models it can pick, once they are read. It is saved apart from
 * the settings form, so it follows changes made elsewhere without touching the form's drafts.
 */
export function useBotFallback(botId: string) {
  const { t } = useLingui();
  const read = rpcQuery("bots/get", { botId });
  const bot = useScreenQuery(read);
  useRosterSignals(
    () => refreshQueriesAfterSignal(queryClient, { queryKey: read.queryKey, exact: true }),
    true,
  );
  const me = useScreenQuery(rpcQuery("me"));
  const catalog = useScreenQuery(rpcQuery("models/list"));
  const credentials = useScreenQuery(rpcQuery("models/credentials"));
  return {
    error: bot.error ?? me.error ?? catalog.error ?? credentials.error,
    state:
      bot.data && me.data && catalog.data && credentials.data
        ? botFallbackState({
            credentials: credentials.data,
            catalog: catalog.data.map(localizeModelEntry),
            me: me.data,
            fallback: bot.data.fallbackModel,
            defaultLabel: t`Default`,
          })
        : null,
  };
}
