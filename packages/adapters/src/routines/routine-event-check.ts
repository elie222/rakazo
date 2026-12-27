import type { DescribedRoutine } from "@rakazo/core";
import { INBOUND_ROUTINE_MAX, mapAtMost, withAbort } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { spacePaused } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { InboundSource } from "../webhooks/inbound-delivery.js";
import { inboundDeliveryClientNonce } from "../webhooks/inbound-delivery.js";
import { uncheckedRoutinesNote } from "./routine-event-check.prompt.js";

export type RoutineEventQuestion = {
  bot: { id: string; spaceId: string; userId: string };
  description: string;
  event: string;
  signal: AbortSignal;
};

export interface RoutineEventJudge {
  /** Whether the event fits the description; undefined when it cannot tell. */
  fits(question: RoutineEventQuestion): Promise<boolean | undefined>;
}

type RoutineEventCheckDeps = {
  prisma: Pick<PrismaClient, "message" | "space">;
  eventJudge?: RoutineEventJudge;
};

/** Every kind of event but a Git one, whose routines take no description. */
type JudgedSource = Exclude<InboundSource, "github"> | "watch";

const CHECK_TIMEOUT_MS = 20_000;
/** A webhook's sender waits for its answer, and often gives up after 5 seconds and sends again. */
const WEBHOOK_CHECK_TIMEOUT_MS = 4_000;

/** Events of one save or delivery that are checked side by side. */
const EVENTS_CHECKED_AT_ONCE = 8;

/** The longest that checking `count` events may take where nobody waits for an answer. */
export const eventCheckBudgetMs = (count = 1) =>
  CHECK_TIMEOUT_MS * Math.ceil(count / EVENTS_CHECKED_AT_ONCE);

/** The longest event a check reads: all a 64 KB webhook can hold, though JSON may write a byte as six. */
const EVENT_MAX_CHARS = 400_000;

/** The routines one event starts, together in one delivery. */
export type RoutineBatch<T> = {
  routines: T[];
  /** Said to the run between its routines and the event. */
  note?: string;
};

/** One event for one bot: which routines it may start, and how. */
export type RoutineArrival<T extends { id: string; name: string }, R> = {
  bot: RoutineEventQuestion["bot"];
  /** `key` is the one its delivery is stored under, so the event sent again is known. */
  event: { source: JudgedSource; key?: string | undefined; payload: Record<string, unknown> };
  routines: {
    matched: readonly DescribedRoutine<T>[];
    /** Looks them up again: a check takes a while, and one may be edited or turned off meanwhile. */
    again: () => Promise<readonly DescribedRoutine<T>[]>;
    max?: number;
  };
  start: (batch: RoutineBatch<DescribedRoutine<T>>) => Promise<R>;
};

type ArrivalOutcome<R> = { started?: R; paused?: true };

export const needsEventCheck = ({
  routines,
}: {
  routines: { matched: readonly { description?: string }[] };
}) => routines.matched.some(({ description }) => description);

/**
 * Starts the routines the events of one save or delivery are for; every kind of event a description
 * can narrow passes here. An event starts all its routines in one delivery, so it is either still to
 * come or done, wherever the process stops: when one of them has a description, the event is checked
 * first and nothing starts before. Events are checked side by side, and each starts once it and the
 * earlier ones are answered. One that
 * does not fit starts nothing for that routine, and a check that fails or cannot tell starts it with
 * a note that says so. An event is only ever judged, so its text decides whether a routine starts
 * and never what it does.
 */
export async function startRoutinesForEvents<T extends { id: string; name: string }, R>(
  deps: RoutineEventCheckDeps,
  arrivals: readonly RoutineArrival<T, R>[],
): Promise<ArrivalOutcome<R>[]> {
  const outcomes = new Map<RoutineArrival<T, R>, ArrivalOutcome<R>>();
  for (const arrival of arrivals) {
    if (!needsEventCheck(arrival))
      outcomes.set(arrival, await startOnce(arrival, arrival.routines.matched));
  }
  const startInTurn = async (arrival: RoutineArrival<T, R>, earlier: Promise<void>) => {
    const check = await checkArrival(deps, arrival);
    await earlier;
    outcomes.set(arrival, await startChecked(deps, arrival, check));
  };
  let earlier = Promise.resolve();
  await mapAtMost(
    EVENTS_CHECKED_AT_ONCE,
    arrivals.filter(needsEventCheck),
    (arrival) => (earlier = startInTurn(arrival, earlier)),
  );
  return arrivals.map((arrival) => outcomes.get(arrival)!);
}

/** `startRoutinesForEvents` for a single event. */
export async function startRoutinesForEvent<T extends { id: string; name: string }, R>(
  deps: RoutineEventCheckDeps,
  arrival: RoutineArrival<T, R>,
): Promise<ArrivalOutcome<R>> {
  const [outcome] = await startRoutinesForEvents(deps, [arrival]);
  return outcome!;
}

/** The answer for each description the event was judged against; undefined when its check gave none. */
type Verdicts = Map<string, boolean | undefined>;

/** One event's check. A description edited meanwhile is judged within the same time limit. */
type EventCheck = { signal: AbortSignal; verdicts: Verdicts };

const maxOf = ({ routines }: { routines: { max?: number } }) => routines.max ?? INBOUND_ROUTINE_MAX;

/** Starts these routines, plain ones first when there are more than one event may start. */
async function startOnce<T extends { id: string; name: string }, R>(
  arrival: RoutineArrival<T, R>,
  routines: readonly DescribedRoutine<T>[],
  verdicts?: Verdicts,
): Promise<ArrivalOutcome<R>> {
  const starting = [
    ...routines.filter(({ description }) => !description),
    ...routines.filter(({ description }) => description),
  ].slice(0, maxOf(arrival));
  if (!starting.length) return {};
  const unchecked = starting.flatMap(({ name, description }) =>
    description && verdicts && verdicts.get(description) === undefined
      ? [{ name, description }]
      : [],
  );
  const note = unchecked.length ? uncheckedRoutinesNote(unchecked) : undefined;
  return { started: await arrival.start({ routines: starting, ...(note ? { note } : {}) }) };
}

/** Checks an event against its routines' descriptions; undefined for one delivered before. */
async function checkArrival<T extends { id: string; name: string }>(
  deps: RoutineEventCheckDeps,
  arrival: RoutineArrival<T, unknown>,
): Promise<EventCheck | undefined> {
  if (await delivered(deps.prisma, arrival)) return undefined;
  const check: EventCheck = {
    signal: AbortSignal.timeout(
      arrival.event.source === "webhook" ? WEBHOOK_CHECK_TIMEOUT_MS : CHECK_TIMEOUT_MS,
    ),
    verdicts: new Map(),
  };
  await currentRoutines(deps, arrival, check);
  return check;
}

/** The event's routines as they are now, once every description they have is answered. */
async function currentRoutines<T extends { id: string; name: string }>(
  deps: RoutineEventCheckDeps,
  arrival: RoutineArrival<T, unknown>,
  check: EventCheck,
): Promise<DescribedRoutine<T>[]> {
  const waiting = new Set(arrival.routines.matched.map(({ id }) => id));
  let current: DescribedRoutine<T>[];
  do {
    current = (await arrival.routines.again()).filter(({ id }) => waiting.has(id));
  } while (await judge(deps.eventJudge, arrival, current, check));
  return current;
}

async function startChecked<T extends { id: string; name: string }, R>(
  deps: RoutineEventCheckDeps,
  arrival: RoutineArrival<T, R>,
  check: EventCheck | undefined,
): Promise<ArrivalOutcome<R>> {
  // Sent again after it started its routines: the same delivery only wakes their run.
  if (!check) return startOnce(arrival, arrival.routines.matched);
  const current = await currentRoutines(deps, arrival, check);
  const { verdicts } = check;
  const starting = current.filter(
    ({ description }) => !description || verdicts.get(description) !== false,
  );
  if (!starting.length) return {};
  if (await spacePaused(deps.prisma, arrival.bot.spaceId)) return { paused: true };
  return startOnce(arrival, starting, verdicts);
}

/**
 * Judges the event side by side against each description that has no answer yet, unless the routines
 * without one already are as many as may start. Returns whether there were any to judge.
 */
async function judge<T extends { id: string; name: string }>(
  eventJudge: RoutineEventJudge | undefined,
  arrival: RoutineArrival<T, unknown>,
  routines: readonly DescribedRoutine<T>[],
  { signal, verdicts }: EventCheck,
): Promise<boolean> {
  if (routines.filter(({ description }) => !description).length >= maxOf(arrival)) return false;
  const open = new Set(
    routines.flatMap(({ description }) =>
      description && !verdicts.has(description) ? [description] : [],
    ),
  );
  if (!open.size) return false;
  const { bot } = arrival;
  const { source, payload } = arrival.event;
  const event = JSON.stringify(payload);
  await Promise.all(
    Array.from(open, async (description) => {
      const fits =
        eventJudge && event.length <= EVENT_MAX_CHARS
          ? await bestEffort(
              "check routine event",
              withAbort(eventJudge.fits({ bot, description, event, signal }), signal),
            )
          : undefined;
      const routineIds = routines
        .filter((row) => row.description === description)
        .map(({ id }) => id);
      if (fits === undefined)
        getLogger().warn("routine event started unchecked", { source, routineIds });
      if (fits === false)
        getLogger().info("routine event did not fit its description", { source, routineIds });
      verdicts.set(description, fits);
    }),
  );
  return true;
}

/** Whether the event already started its routines; one without a key cannot be recognised. */
async function delivered(
  prisma: Pick<PrismaClient, "message">,
  { bot, event }: Pick<RoutineArrival<{ id: string; name: string }, unknown>, "bot" | "event">,
): Promise<boolean> {
  if (event.source === "watch" || !event.key) return false;
  const message = await prisma.message.findFirst({
    where: {
      clientNonce: inboundDeliveryClientNonce(event.source, bot.id, event.key),
      thread: { OR: [{ botId: bot.id }, { memberBotId: bot.id, memberUserId: bot.userId }] },
    },
    select: { id: true },
  });
  return message !== null;
}
