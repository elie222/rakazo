import { useIsFetching } from "@tanstack/react-query";
import { queryClient, refreshRpcQueries, rpcQuery, useSave } from "../query/query";

export function useTemplateSave(botId: string, fingerprint: string, onSaved: () => void) {
  const { queryKey } = rpcQuery("bots/templateSharing", { botId });
  const fetching = useIsFetching({ queryKey }, queryClient);
  const action = useSave({
    async save(summary: string | null, send) {
      if (summary === null) await send("bots/unshareTemplate", { botId });
      else await send("bots/shareTemplate", { botId, fingerprint, summary });
    },
    stale: [queryKey],
    onFailed: (_, summary) => {
      if (summary !== null) void refreshRpcQueries("bots/templateSharing");
    },
    onSaved,
    closesScreen: true,
  });
  const refreshing = action.error !== null && action.input !== null && fetching > 0;
  return {
    pending: action.pending || refreshing,
    sending: action.pending && action.input !== null,
    error: action.error,
    submit: (summary: string) => action.run(summary),
    stop: () => action.run(null),
  };
}
