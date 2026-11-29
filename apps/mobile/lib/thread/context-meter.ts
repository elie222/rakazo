import { useEffect, useRef } from "react";
import { rpcQuery } from "../query/query";
import { useScreenQuery } from "../query/screen-query";
import type { ContextMeterData } from "./context-meter-data";
import { chatModelRef, computeContextMeter } from "./context-meter-data";

export type { ContextMeterData } from "./context-meter-data";
export { formatTokenCount } from "./context-meter-data";

/**
 * The meter for a one-to-one bot chat. `runKey` is the chat's run and its status as the thread's
 * live snapshot reports them: when it changes (a reply finished), usage is read again so the new
 * answer is counted without waiting for the next screen focus.
 */
export function useContextMeter(
  botId: string | undefined,
  runKey: string,
): ContextMeterData | null {
  const enabled = Boolean(botId);
  const usage = useScreenQuery(rpcQuery("usage/list"), { enabled });
  const catalog = useScreenQuery(rpcQuery("models/list"), { enabled }).data;
  const credentials = useScreenQuery(rpcQuery("models/credentials"), { enabled }).data;
  // Before the bot has a recent recorded answer, its window still comes from the model it uses.
  const bot = useScreenQuery(rpcQuery("bots/get", { botId: botId ?? "" }), { enabled }).data;
  const me = useScreenQuery(rpcQuery("me"), { enabled }).data;
  const { refetch } = usage;
  const lastRunKey = useRef(runKey);
  useEffect(() => {
    if (lastRunKey.current === runKey) return;
    lastRunKey.current = runKey;
    if (enabled) void refetch({ cancelRefetch: false });
  }, [enabled, refetch, runKey]);
  return computeContextMeter(botId, usage.data, catalog, credentials, chatModelRef(bot, me));
}
