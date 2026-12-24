import { Trans, useLingui } from "@lingui/react/macro";
import { Disclosure, SectionHeading } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useSpaceQueries } from "../../lib/query/query";

/** Events that did not fit the routine's description, so their owner can catch a wrong skip. */
export function RoutineSkippedEvents({ routineId }: { routineId: string }) {
  const { i18n } = useLingui();
  const queries = useSpaceQueries();
  const { data: events } = useQuery(
    queries.routines.skippedEvents.queryOptions({ input: { routineId } }),
  );
  if (!events?.length) return null;
  return (
    <section data-testid="routine-skipped-events" className="mt-10 text-muted-foreground">
      <SectionHeading>
        <Trans>Skipped events</Trans>
      </SectionHeading>
      <ul className="mt-2 divide-y divide-border">
        {events.map((event) => (
          <li key={event.id} className="py-2 text-body-sm">
            <Disclosure
              summaryClassName="w-full items-start"
              summary={
                <span className="min-w-0 flex-1">
                  <time dateTime={event.at}>
                    {new Date(event.at).toLocaleString(i18n.locale || "en")}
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
    </section>
  );
}
