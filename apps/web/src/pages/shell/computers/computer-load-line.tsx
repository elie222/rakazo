import { t } from "@lingui/core/macro";
import { useNow } from "@rakazo/chat-ui/hooks";
import { COMPUTER_LOAD_HEARTBEAT_MS, computerLoadParts } from "@rakazo/core";
import { cn, Progress } from "@rakazo/ui-web";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { computerLoadPreference } from "../../../lib/preferences/computer-load-preference";
import { useSpaceQueries } from "../../../lib/query/query";
import { useSpaceRpc } from "../../../lib/query/space-rpc";

/** The meters and caption render only while this bot's computer is running and can report load. */
export function computerLoadShown(
  computer: { botId: string; state: string; loadAvailable?: boolean } | null | undefined,
  botId: string | undefined,
): boolean {
  return Boolean(
    botId && computer?.botId === botId && computer.state === "running" && computer.loadAvailable,
  );
}

/**
 * The running computer's CPU and memory use, or nothing while there is no reading (the server
 * answers none for a computer that is not running). It reads once and again on the server's
 * `computerLoad` signal; the heartbeat only says someone is looking, so the server keeps measuring.
 */
function useComputerLoad(botId: string) {
  const rpc = useSpaceRpc();
  const queries = useSpaceQueries();
  const load = useQuery(queries.computer.load.queryOptions({ input: { botId } })).data;
  const watch = useMutation({ mutationFn: () => rpc.computer.watchLoad({ botId }) });
  const beat = useNow(COMPUTER_LOAD_HEARTBEAT_MS);
  useEffect(() => {
    if (document.visibilityState === "visible") watch.mutate();
  }, [beat, botId]);
  return load ? computerLoadParts(load) : undefined;
}

/** The load as two meters, under the computer's preview. */
export function ComputerLoadLine({ botId }: { botId: string }) {
  if (!computerLoadPreference.use()) return null;
  return <ComputerLoadMeters botId={botId} />;
}

function ComputerLoadMeters({ botId }: { botId: string }) {
  const load = useComputerLoad(botId);
  if (!load) return null;
  return (
    <div data-testid="computer-load" className="mt-3 grid grid-cols-2 gap-4">
      <LoadMeter label={t`CPU`} value={load.cpu} text={t`${load.cpu}%`} />
      <LoadMeter
        label={t`RAM`}
        value={load.memPercent}
        text={t`${load.used} of ${load.total} GB`}
      />
    </div>
  );
}

/** The load as one short line, for the chat header and the full-window computer. */
export function ComputerLoadCaption({ botId, className }: { botId: string; className?: string }) {
  if (!computerLoadPreference.use()) return null;
  return <ComputerLoadText botId={botId} className={className} />;
}

function ComputerLoadText({ botId, className }: { botId: string; className?: string }) {
  const load = useComputerLoad(botId);
  if (!load) return null;
  return (
    <span
      data-testid="computer-load-caption"
      className={cn(
        "flex min-w-0 gap-2 text-body-sm tabular-nums text-muted-foreground [&>span]:truncate",
        className,
      )}
    >
      <span>{t`CPU ${load.cpu}%`}</span>
      <span>{t`RAM ${load.used} of ${load.total} GB`}</span>
    </span>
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
