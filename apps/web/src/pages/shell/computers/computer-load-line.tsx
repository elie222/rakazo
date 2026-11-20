import { t } from "@lingui/core/macro";
import { useNow } from "@rakazo/chat-ui/hooks";
import { COMPUTER_LOAD_HEARTBEAT_MS, computerLoadParts } from "@rakazo/core";
import { Progress } from "@rakazo/ui-web";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { useSpaceQueries } from "../../../lib/query/query";
import { useSpaceRpc } from "../../../lib/query/space-rpc";

/**
 * The running computer's CPU and memory use, as two meters or, `compact`, as one line of text for
 * the full-window header; nothing while there is no reading. It reads once and again on the
 * server's `computerLoad` signal; the heartbeat only says someone is looking, so the server keeps
 * measuring.
 */
export function ComputerLoadLine({ botId, compact }: { botId: string; compact?: boolean }) {
  const rpc = useSpaceRpc();
  const queries = useSpaceQueries();
  const load = useQuery(queries.computer.load.queryOptions({ input: { botId } })).data;
  const watch = useMutation({ mutationFn: () => rpc.computer.watchLoad({ botId }) });
  const beat = useNow(COMPUTER_LOAD_HEARTBEAT_MS);
  useEffect(() => {
    if (document.visibilityState === "visible") watch.mutate();
  }, [beat, botId]);
  if (!load) return null;
  const { cpu, memPercent, used, total } = computerLoadParts(load);
  const cpuText = t`${cpu}%`;
  const memText = t`${used}/${total} GB`;
  if (compact) {
    return (
      <span
        data-testid="computer-load"
        className="hidden shrink-0 gap-3 text-body-sm tabular-nums text-foreground sm:flex"
      >
        <span>
          <span className="text-muted-foreground">{t`CPU`}</span> {cpuText}
        </span>
        <span>
          <span className="text-muted-foreground">{t`RAM`}</span> {memText}
        </span>
      </span>
    );
  }
  return (
    <div data-testid="computer-load" className="mt-3 grid grid-cols-2 gap-4">
      <LoadMeter label={t`CPU`} value={cpu} text={cpuText} />
      <LoadMeter label={t`RAM`} value={memPercent} text={memText} />
    </div>
  );
}

function LoadMeter({ label, value, text }: { label: string; value: number; text: string }) {
  return (
    <Progress value={value} aria-label={label} className="min-w-0 gap-1.5">
      <span className="text-body-sm text-muted-foreground">{label}</span>
      <span className="ms-auto truncate text-body-sm font-medium tabular-nums text-foreground">
        {text}
      </span>
    </Progress>
  );
}
