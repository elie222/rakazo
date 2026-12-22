import { refreshRpcQueries, rpcQuery, useSave } from "../query/query";

export function useTemplateSave(botId: string, fingerprint: string, onSaved: () => void) {
  const action = useSave({
    async save(summary: string | null, send) {
      if (summary === null) await send("bots/unshareTemplate", { botId });
      else await send("bots/shareTemplate", { botId, fingerprint, summary });
    },
    stale: [rpcQuery("bots/templateSharing", { botId }).queryKey],
    onFailed: (_, summary) => {
      if (summary !== null) void refreshRpcQueries("bots/templateSharing");
    },
    onSaved,
    closesScreen: true,
  });
  return {
    pending: action.pending,
    sending: action.pending && action.input !== null,
    error: action.error,
    submit: (summary: string) => action.run(summary),
    stop: () => action.run(null),
  };
}
