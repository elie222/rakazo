import { memberLimits } from "@rakazo/contracts";
import { routineModels } from "@rakazo/i18n/routine-model";
import { rpcQuery } from "../query/query";
import { useScreenQuery } from "../query/screen-query";

export function useRoutineModels(botId: string) {
  const bot = useScreenQuery(rpcQuery("bots/get", { botId }), { enabled: Boolean(botId) });
  const me = useScreenQuery(rpcQuery("me"));
  const catalog = useScreenQuery(rpcQuery("models/list"));
  const credentials = useScreenQuery(rpcQuery("models/credentials"));
  const locked = memberLimits(useScreenQuery(rpcQuery("spacePolicy/get")).data).model;
  return routineModels({
    bot: bot.data,
    me: me.data,
    catalog: catalog.data,
    credentials: credentials.data,
    locked,
  });
}
