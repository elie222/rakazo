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
import { routineRunLateLabel, routineScriptRows, runStatusLabel } from "@rakazo/i18n/activity";
import { translateRunError } from "@rakazo/i18n/run-error";
import { Button, Disclosure, SectionHeading, Spinner } from "@rakazo/ui-web";
import { useInfiniteQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { Link } from "react-router-dom";
import { useSpaceQueries } from "../../lib/query/query";
import { statusTone } from "../space/ActivityList";

export function RoutineRunHistory({ routineId }: { routineId: string }) {
  const { i18n, t } = useLingui();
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
  const script = history.data?.pages[0]?.script;
  const scriptRows = script ? routineScriptRows(script, i18n.locale || "en") : [];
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
      {script ? (
        <Disclosure className="mt-4" summary={t`Saved script`}>
          {scriptRows.length > 0 ? (
            <dl className="mt-2">
              {scriptRows.map(({ label, value }) => (
                <div key={label} className="flex justify-between gap-4 py-1 text-body-sm">
                  <dt>{label}</dt>
                  <dd className="text-foreground tabular-nums">{value}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          {script.code === null ? (
            <p className="mt-2">
              <Trans>Source withheld for privacy.</Trans>
            </p>
          ) : (
            <pre
              dir="ltr"
              className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-body-sm text-foreground"
            >
              <code>{script.code}</code>
            </pre>
          )}
        </Disclosure>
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
      {run.status === "failed" && run.error ? (
        <FailedRunError error={run.error} locale={locale} />
      ) : null}
    </li>
  );
}

function FailedRunError({ error, locale }: { error: string; locale: string }) {
  const { t } = useLingui();
  const classified = normalizeRunError(error, translateRunError, locale);
  const display = runErrorDisplay(classified);
  return (
    <div className="-mt-1 pb-2 text-destructive">
      <p>{display?.headline ?? classified.summary}</p>
      {display?.hasMoreDetails ? (
        <Disclosure key={error} className="mt-1" summary={t`Details`}>
          <pre className="mt-2 whitespace-pre-wrap break-words text-label">{error}</pre>
        </Disclosure>
      ) : null}
    </div>
  );
}
