import { Trans, useLingui } from "@lingui/react/macro";
import type { RoutineRun, RoutineRunCursor } from "@rakazo/contracts";
import {
  formatRoutineRunAt,
  mergeRoutineRunPages,
  normalizeRunError,
  routineHistoryPage,
  routineRunAt,
  runErrorDisplay,
} from "@rakazo/core";
import { usageFormatters, usageModelKey } from "@rakazo/core/usage-model-labels";
import { routineRunLateLabel, runStatusLabel } from "@rakazo/i18n/activity";
import { translateRunError } from "@rakazo/i18n/run-error";
import { Button, Disclosure, SectionHeading, Spinner } from "@rakazo/ui-web";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@rakazo/ui-web/components/ui/table";
import { useInfiniteQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { Link } from "react-router-dom";
import { useUsageModelLabels } from "../../lib/billing/use-usage-model-labels";
import { useSpaceQueries } from "../../lib/query/query";
import { statusTone } from "../space/ActivityList";

export function RoutineRunHistory({ routineId }: { routineId: string }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const history = useInfiniteQuery(
    queries.routines.history.infiniteOptions({
      input: (before: RoutineRunCursor | null) => routineHistoryPage(routineId, before),
      initialPageParam: null as RoutineRunCursor | null,
      getNextPageParam: (page) => page.nextCursor,
      refetchOnWindowFocus: "always",
    }),
  );
  const runs = history.data ? mergeRoutineRunPages(history.data.pages) : null;
  // A routine that has never run has no history to show.
  if (runs?.length === 0 && !history.isError) return null;

  return (
    <section data-testid="routine-run-history" className="mt-10 text-body text-muted-foreground">
      <SectionHeading>
        <Trans>Run history</Trans>
      </SectionHeading>
      {history.isError ? (
        <div className="mt-2">
          <p role="alert" className="text-body text-destructive">
            <Trans>Could not load run history</Trans>
          </p>
          {!history.isFetchNextPageError ? (
            <Button
              variant="text"
              disabled={history.isFetching}
              onClick={() => void history.refetch({ cancelRefetch: false })}
              className="mt-1 font-normal"
            >
              <Trans>Try again</Trans>
            </Button>
          ) : null}
        </div>
      ) : null}
      {runs === null ? (
        history.isPending ? (
          <p className="mt-2 text-body">
            <Spinner aria-label={t`Loading…`} />
          </p>
        ) : null
      ) : (
        <ul className="mt-2 divide-y divide-border">
          {runs.map((run) => (
            <RunRow key={run.id} run={run} />
          ))}
        </ul>
      )}
      {history.hasNextPage ? (
        <Button
          variant="text"
          disabled={history.isFetching}
          onClick={() => void history.fetchNextPage({ cancelRefetch: false })}
          className="mt-1 font-normal"
        >
          <Trans>Load older runs</Trans>
        </Button>
      ) : null}
    </section>
  );
}

function RunRow({ run }: { run: RoutineRun }) {
  const { i18n, t } = useLingui();
  const locale = i18n.locale || "en";
  const at = routineRunAt(run);
  const lateLabel = routineRunLateLabel(run);
  const chatTo = run.messageId
    ? run.groupId
      ? `/app/g/${encodeURIComponent(run.groupId)}?m=${encodeURIComponent(run.messageId)}`
      : `/app/${encodeURIComponent(run.botId)}?m=${encodeURIComponent(run.messageId)}`
    : null;
  const line = (
    <>
      <time dateTime={at} title={new Date(at).toLocaleString(locale)} className="text-foreground">
        {formatRoutineRunAt(run, locale)}
      </time>
      {lateLabel ? <span>{lateLabel}</span> : null}
      {run.status !== "completed" ? (
        <span className={`ml-auto ${statusTone(run.status)}`}>{runStatusLabel(run.status)}</span>
      ) : chatTo ? null : (
        <span className="ml-auto">{t`No reply`}</span>
      )}
      {chatTo ? (
        <ChevronRight
          aria-hidden
          className={`size-4 shrink-0 ${run.status === "completed" ? "ml-auto" : ""}`}
        />
      ) : null}
    </>
  );
  const error =
    run.status === "failed" && run.error
      ? normalizeRunError(run.error, translateRunError, locale)
      : null;
  const display = runErrorDisplay(error);
  const usage = run.usage?.length ? run.usage : null;
  const lineClass = "-mx-2 flex items-center gap-3 rounded-md px-2 py-2";
  return (
    <li data-testid="routine-run-row" className="text-body-sm">
      {chatTo ? (
        <Link to={chatTo} className={`${lineClass} hover:bg-accent`}>
          {line}
        </Link>
      ) : (
        <div className={lineClass}>{line}</div>
      )}
      {error || usage ? (
        <div className={`-mt-1 pb-2 ${error ? "text-destructive" : ""}`}>
          {error ? <p>{display?.headline ?? error.summary}</p> : null}
          {display?.hasMoreDetails || usage ? (
            <Disclosure key={run.error} className={error ? "mt-1" : ""} summary={t`Details`}>
              {display?.hasMoreDetails ? (
                <pre className="mt-2 whitespace-pre-wrap break-words text-label">{run.error}</pre>
              ) : null}
              {usage ? <RunUsage usage={usage} /> : null}
            </Disclosure>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function RunUsage({ usage }: { usage: NonNullable<RoutineRun["usage"]> }) {
  const { i18n } = useLingui();
  const { byKey } = useUsageModelLabels(usage);
  const { figure } = usageFormatters(i18n.locale, "day");
  return (
    <Table className="mt-1 text-label text-muted-foreground">
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          <TableHead className="text-muted-foreground">
            <Trans>Model</Trans>
          </TableHead>
          <TableHead className="text-right text-muted-foreground">
            <Trans>Input</Trans>
          </TableHead>
          <TableHead className="text-right text-muted-foreground">
            <Trans>Cached</Trans>
          </TableHead>
          <TableHead className="text-right text-muted-foreground">
            <Trans>Output</Trans>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {usage.map((row) => (
          <TableRow key={usageModelKey(row)} className="hover:bg-transparent">
            <TableCell className="whitespace-normal text-foreground">
              {byKey.get(usageModelKey(row))?.label}
            </TableCell>
            <TableCell className="text-right tabular-nums">{figure(row, "inputTokens")}</TableCell>
            <TableCell className="text-right tabular-nums">{figure(row, "cachedTokens")}</TableCell>
            <TableCell className="text-right tabular-nums">{figure(row, "outputTokens")}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
