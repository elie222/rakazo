import { t } from "@lingui/core/macro";
import { useNow } from "@rakazo/chat-ui/hooks";
import { COMPUTER_LOAD_HEARTBEAT_MS, computerLoadParts } from "@rakazo/core";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { useSpaceQueries } from "../../../lib/query/query";
import { useSpaceRpc } from "../../../lib/query/space-rpc";

/**
 * The running computer's CPU and memory use on one line, or nothing while there is no reading.
 * It reads once and again on the server's `computerLoad` signal; the heartbeat only says someone
 * is looking, so the server keeps measuring.
 */
export function ComputerLoadLine({ botId }: { botId: string }) {
  const rpc = useSpaceRpc();
  const queries = useSpaceQueries();
  const load = useQuery(queries.computer.load.queryOptions({ input: { botId } })).data;
  const watch = useMutation({ mutationFn: () => rpc.computer.watchLoad({ botId }) });
  const beat = useNow(COMPUTER_LOAD_HEARTBEAT_MS);
  useEffect(() => {
    if (document.visibilityState === "visible") watch.mutate();
  }, [beat, botId]);
  if (!load) return null;
  const { cpu, used, total } = computerLoadParts(load);
  return (
    <p
      data-testid="computer-load"
      className="mt-2 flex flex-wrap gap-x-3 text-body text-muted-foreground"
    >
      <span>{t`CPU ${cpu}%`}</span>
      <span>{t`RAM ${used}/${total} GB`}</span>
    </p>
  );
}
