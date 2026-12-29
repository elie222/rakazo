import { useLingui } from "@lingui/react/macro";
import type { Bot } from "@rakazo/contracts";
import { botFallbackState } from "@rakazo/core";
import { localizeModelEntry } from "@rakazo/i18n/model-provider";
import { rpcQuery } from "../query/query";
import { useScreenQuery } from "../query/screen-query";

/** A bot's fallback model with the models it can pick, once they are read. */
export function useBotFallback(bot: Pick<Bot, "fallbackModel"> | undefined) {
  const { t } = useLingui();
  const me = useScreenQuery(rpcQuery("me"));
  const catalog = useScreenQuery(rpcQuery("models/list"));
  const credentials = useScreenQuery(rpcQuery("models/credentials"));
  return {
    error: me.error ?? catalog.error ?? credentials.error,
    state:
      bot && me.data && catalog.data && credentials.data
        ? botFallbackState({
            credentials: credentials.data,
            catalog: catalog.data.map(localizeModelEntry),
            me: me.data,
            fallback: bot.fallbackModel,
            defaultLabel: t`Default`,
          })
        : null,
  };
}
