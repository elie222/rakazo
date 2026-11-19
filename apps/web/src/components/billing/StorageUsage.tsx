import { useLingui } from "@lingui/react/macro";
import { formatFileSize } from "@rakazo/core";
import { Progress } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useSpaceQueries } from "../../lib/query/query";

/** Settings > Usage: what the person's files take of the server's per-person limit. */
export function StorageUsage() {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const { data } = useQuery({ ...queries.usage.storage.queryOptions(), staleTime: 60_000 });
  // Only servers that set a limit show it.
  if (!data?.limitBytes) return null;
  const used = formatFileSize(data.usedBytes);
  const limit = formatFileSize(data.limitBytes);
  const percent = Math.min(100, Math.round((data.usedBytes / data.limitBytes) * 100));
  const label = t`Storage`;
  return (
    <div data-testid="storage-usage" className="mb-3 rounded-xl border border-border px-4 py-3">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-body font-medium text-foreground">{label}</span>
        <span className="min-w-0 truncate text-body-sm tabular-nums text-muted-foreground">
          {t`${used} of ${limit} used`}
        </span>
      </div>
      <Progress
        value={percent}
        aria-label={label}
        className={
          percent >= 100
            ? "mt-2 [&_[data-slot=progress-indicator]]:bg-destructive"
            : "mt-2 [&_[data-slot=progress-indicator]]:bg-link"
        }
      />
    </div>
  );
}
