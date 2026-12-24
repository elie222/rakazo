import { Trans, useLingui } from "@lingui/react/macro";
import type { RoutineRunCursor } from "@rakazo/contracts";
import { formatHistoryTime } from "@rakazo/core";
import { Button, Disclosure, SectionHeading } from "@rakazo/ui-web";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Notice } from "../../components/Notice";
import { useSpaceQueries } from "../../lib/query/query";

/** Events that did not fit the routine's description, so their owner can catch a wrong skip. */
export function RoutineSkippedEvents({ routineId }: { routineId: string }) {
  const { i18n } = useLingui();
  const locale = i18n.locale || "en";
  const queries = useSpaceQueries();
  const skipped = useInfiniteQuery(
    queries.routines.skippedEvents.infiniteOptions({
      input: (before: RoutineRunCursor | null) => ({ routineId, ...(before ? { before } : {}) }),
      initialPageParam: null as RoutineRunCursor | null,
      getNextPageParam: (page) => page.nextCursor,
      refetchOnWindowFocus: "always",
    }),
  );
  const events = skipped.data?.pages.flatMap((page) => page.events) ?? [];
  if (!events.length && !skipped.isError) return null;
  return (
    <section data-testid="routine-skipped-events" className="mt-10 text-muted-foreground">
      <SectionHeading>
        <Trans>Skipped events</Trans>
      </SectionHeading>
      {skipped.isError ? (
        <Notice tone="error" className="mt-2">
          <Trans>Could not load skipped events</Trans>{" "}
          {!skipped.isFetchNextPageError ? (
            <Button
              variant="text"
              disabled={skipped.isFetching}
              onClick={() => void skipped.refetch({ cancelRefetch: false })}
            >
              <Trans>Try again</Trans>
            </Button>
          ) : null}
        </Notice>
      ) : null}
      <ul className="mt-2 divide-y divide-border">
        {events.map((event) => (
          <li key={event.id} className="py-2 text-body-sm">
            <Disclosure
              summaryClassName="w-full items-start"
              summary={
                <span className="min-w-0 flex-1">
                  <time dateTime={event.at} title={new Date(event.at).toLocaleString(locale)}>
                    {formatHistoryTime(event.at, locale)}
                  </time>
                  <span
                    dir="auto"
                    className="line-clamp-2 break-words text-foreground group-data-open/disclosure:hidden"
                  >
                    {event.text}
                  </span>
                </span>
              }
            >
              <p dir="auto" className="whitespace-pre-wrap break-words text-foreground">
                {event.text}
              </p>
            </Disclosure>
          </li>
        ))}
      </ul>
      {skipped.hasNextPage ? (
        <Button
          variant="text"
          disabled={skipped.isFetching}
          onClick={() => void skipped.fetchNextPage({ cancelRefetch: false })}
          className="mt-1 font-normal"
        >
          <Trans>Load older events</Trans>
        </Button>
      ) : null}
    </section>
  );
}
