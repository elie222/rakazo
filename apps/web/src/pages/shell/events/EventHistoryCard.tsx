import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { ChevronRightIcon, ZapIcon } from "lucide-react";
import { useSpaceQueries } from "../../../lib/query/query";
import { errorCode } from "../../../lib/query/user-error";
import { eventMatches } from "./bot-event-match";

/** One event in a bot-to-bot history: what it was, when, and why it woke this pair's receiver. */
export function EventHistoryCard({
  botId,
  eventId,
  event,
  createdAt,
  from,
  receiverId,
  onOpen,
}: {
  botId: string;
  eventId: string;
  event: string;
  createdAt: string;
  from: { name: string; color: string };
  receiverId: string;
  onOpen: () => void;
}) {
  const { t, i18n } = useLingui();
  const queries = useSpaceQueries();
  const detail = useQuery({
    ...queries.routines.spaceEvent.queryOptions({ input: { botId, eventId } }),
    // Only its owner can open an event, and a pruned one is gone for good.
    retry: (count, error) => errorCode(error) !== "NOT_FOUND" && count < 2,
  });
  const receivers = detail.data?.receivers.filter((receiver) => receiver.fired) ?? [];
  const receiver = receivers.find((entry) => entry.botId === receiverId);
  const matches = receiver && detail.data ? eventMatches(receiver, detail.data.data) : [];
  const others = receivers.length - (receiver ? 1 : 0);
  // A glimpse of the data beside any match, so a run of the same event still tells them apart.
  const glimpse = Object.entries(detail.data?.data ?? {})
    .filter(
      ([key, value]) =>
        ["string", "number", "boolean"].includes(typeof value) &&
        !matches.some((match) => match.key === key),
    )
    .slice(0, matches.length > 0 ? 1 : 2);
  const topic = event.slice(event.indexOf(".") + 1);
  const time = new Intl.DateTimeFormat(i18n.locale || "en", { timeStyle: "short" }).format(
    new Date(createdAt),
  );
  return (
    <button
      type="button"
      data-testid="peer-event-card"
      onClick={onOpen}
      className="group flex w-[22rem] max-w-[80%] flex-col gap-1.5 rounded-2xl border border-border bg-card px-4 py-3 text-start transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
    >
      <span className="flex items-center gap-2 text-label">
        <span className="truncate font-medium" style={{ color: from.color }} dir="auto">
          {from.name}
        </span>
        <span className="ms-auto shrink-0 text-muted-foreground">{time}</span>
      </span>
      <span className="flex items-center gap-1.5">
        <ZapIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="truncate font-mono text-body">{topic}</span>
        <ChevronRightIcon
          aria-hidden="true"
          className="ms-auto size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 rtl:rotate-180"
        />
      </span>
      {matches.length > 0 || glimpse.length > 0 || others > 0 ? (
        <span className="flex flex-wrap items-center gap-1">
          {matches.map((match) => (
            <span
              key={match.field}
              data-testid="bot-event-match"
              className="rounded-full bg-success/15 px-2 py-0.5 font-mono text-label text-success"
            >
              {match.field}: {match.actual ?? match.wanted.join(" / ")}
            </span>
          ))}
          {glimpse.map(([key, value]) => (
            <span
              key={key}
              data-testid="peer-event-data"
              className="max-w-[12rem] truncate rounded-full bg-muted px-2 py-0.5 font-mono text-label text-muted-foreground"
            >
              {key}: {String(value)}
            </span>
          ))}
          {others > 0 ? (
            <span className="text-label text-muted-foreground">
              {t`${plural(others, { one: "Also woke # bot", other: "Also woke # bots" })}`}
            </span>
          ) : null}
        </span>
      ) : null}
    </button>
  );
}
