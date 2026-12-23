import type { AppBootstrap, Bot, ThreadSnapshot } from "@rakazo/contracts";
import { activeThreadRuns, isRunWorking } from "@rakazo/core";
import type { SpaceQueries } from "../query/query";
import { queryClient } from "../query/query";

/** The loaded copy of a bot's chat that can be drawn before a fresh read, if it is still current enough. */
export function firstFrameThread(
  queries: SpaceQueries,
  seed: AppBootstrap | undefined,
  bot: Pick<Bot, "id" | "threadId" | "threadStatus">,
): ThreadSnapshot | undefined {
  const thread =
    queryClient.getQueryData(queries.threads.get.queryKey({ input: { botId: bot.id } })) ??
    (seed?.thread?.botId === bot.id ? seed.thread : undefined);
  // A bot switched between shared and private chats opens the viewer's other chat.
  if (!thread || thread.threadId !== bot.threadId) return undefined;
  const working = activeThreadRuns(thread).some((run) => isRunWorking(run.status));
  return bot.threadStatus === undefined || working === isRunWorking(bot.threadStatus)
    ? thread
    : undefined;
}
