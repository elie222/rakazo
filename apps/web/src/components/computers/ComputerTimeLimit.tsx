import { useComputerTimeLimit } from "@rakazo/chat-ui/hooks";
import { timeLimitLine } from "@rakazo/i18n/billing";
import { useQuery } from "@tanstack/react-query";
import { computerUpdates } from "../../lib/computers/computer-updates";
import { useSpaceQueries } from "../../lib/query/query";

/** How long a stopped computer's credits allow, or the countdown before a running one stops. */
export function ComputerTimeLimit({ botId }: { botId: string }) {
  const { data, refetch } = useQuery(
    useSpaceQueries().computer.status.queryOptions({ input: { botId } }),
  );
  const { countdown, availableSeconds } = useComputerTimeLimit(
    data?.botId === botId ? data : undefined,
    refetch,
    computerUpdates,
  );
  const line = timeLimitLine(countdown, availableSeconds);
  if (!line) return null;
  return (
    <p
      role={countdown === null ? undefined : "timer"}
      className={
        countdown === null
          ? "mt-2 text-body-sm text-muted-foreground"
          : "mt-2 text-body-sm tabular-nums text-warning"
      }
    >
      {line}
    </p>
  );
}
