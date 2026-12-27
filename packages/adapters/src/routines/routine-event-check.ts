import type { DescribedRoutine } from "@rakazo/core";
import { INBOUND_ROUTINE_MAX, mapAtMost, withAbort } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { spacePaused, storedMessageBlocks } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { InboundSource } from "../webhooks/inbound-delivery.js";
import { eventDeliveryKey, inboundDeliveryClientNonce } from "../webhooks/inbound-delivery.js";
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

/** A sender that waits for its answer often gives up after 5 seconds and sends the event again. */
const CHECK_TIMEOUT_MS: Record<JudgedSource, number> = {
  webhook: 4_000,
  app_trigger: 4_000,
  space_event: 20_000,
  messaging: 20_000,
  email: 20_000,
  watch: 20_000,
};

/** Events of one save or delivery that are checked side by side. */
const EVENTS_CHECKED_AT_ONCE = 8;

/** The longest one event's check, times the rounds that `count` events of one source take. */
export const eventCheckBudgetMs = (source: JudgedSource, count: number) =>
  CHECK_TIMEOUT_MS[source] * Math.ceil(count / EVENTS_CHECKED_AT_ONCE);

/** The longest event a check reads: all a 64 KB webhook can hold, though JSON may write a byte as six. */
const EVENT_MAX_CHARS = 400_000;

/** Routines that start together: one delivery, under its own key. */
export type RoutineBatch<T> = {
  routines: T[];
  idempotencyKey: string | undefined;
  /** Said to the run between its routines and the event. */
  note?: string;
};

/** One event for one bot: which routines it may start, and how. */
export type RoutineArrival<T extends { id: string; name: string }, R> = {
  bot: RoutineEventQuestion["bot"];
  event: { source: JudgedSource; key?: string | undefined; payload: Record<string, unknown> };
  routines: {
    matched: readonly DescribedRoutine<T>[];
    /** Looks them up again: a check takes a while, and one turned off meanwhile starts nothing. */
    again: () => Promise<readonly DescribedRoutine<T>[]>;
    max?: number;
  };
  start: (batch: RoutineBatch<DescribedRoutine<T>>) => Promise<R>;
};

type ArrivalOutcome<R> = { started: R[]; paused: boolean };

export const needsEventCheck = ({
  routines,
}: {
  routines: { matched: readonly { description?: string }[] };
}) => routines.matched.some(({ description }) => description);

/** Which routines one delivery of an event went to. */
type Delivered = Pick<ReadonlySet<string>, "has" | "size">;

/**
 * A delivery that names none went to every routine there was, or straight to the bot. None is left
 * to start after it, so its size never counts.
 */
const EVERY_ROUTINE: Delivered = { has: () => true, size: 0 };

type PendingArrival<T extends { id: string; name: string }, R> = {
  arrival: RoutineArrival<T, R>;
  outcome: ArrivalOutcome<R>;
  /** The deliveries of an event without a key, which cannot be found again among the messages. */
  unkeyed: Delivered[];
};

/**
 * Starts the routines the events of one save or delivery are for; every kind of event a description
 * can narrow passes here. Routines without a description start at once, in the events' order. The
 * others follow in deliveries of their own once their events were checked, side by side: an event
 * that does not fit starts nothing, and a check that fails or cannot tell starts the routine with a
 * note that says so. An event is only ever judged, so its text decides whether a routine starts and
 * never what it does.
 */
export async function startRoutinesForEvents<T extends { id: string; name: string }, R>(
  deps: RoutineEventCheckDeps,
  arrivals: readonly RoutineArrival<T, R>[],
): Promise<ArrivalOutcome<R>[]> {
  const pending = arrivals.map(
    (arrival): PendingArrival<T, R> => ({
      arrival,
      outcome: { started: [], paused: false },
      unkeyed: [],
    }),
  );
  for (const each of pending) {
    const plain = each.arrival.routines.matched.filter((routine) => !routine.description);
    await startOnce(deps, each, plain);
  }
  const described = pending.filter(({ arrival }) => needsEventCheck(arrival));
  const checks = await mapAtMost(EVENTS_CHECKED_AT_ONCE, described, (each) =>
    checkArrival(deps, each),
  );
  for (const [index, each] of described.entries()) {
    await startChecked(deps, each, checks[index]!);
  }
  return pending.map(({ outcome }) => outcome);
}

/** `startRoutinesForEvents` for a single event. */
export async function startRoutinesForEvent<T extends { id: string; name: string }, R>(
  deps: RoutineEventCheckDeps,
  arrival: RoutineArrival<T, R>,
): Promise<ArrivalOutcome<R>> {
  const [outcome] = await startRoutinesForEvents(deps, [arrival]);
  return outcome!;
}

/** The answer for each routine that was checked; undefined when the check gave none. */
type Verdicts = Map<string, boolean | undefined>;

/** Judges the described routines that did not have the event yet, while it may start any more. */
async function checkArrival<T extends { id: string; name: string }>(
  deps: RoutineEventCheckDeps,
  pending: PendingArrival<T, unknown>,
): Promise<{ had: Set<string>; verdicts: Verdicts }> {
  const { bot, event, routines } = pending.arrival;
  const described = routines.matched.filter((routine) => routine.description);
  const had = new Set<string>();
  let room = routines.max ?? INBOUND_ROUTINE_MAX;
  for (let index = 0; ; index++) {
    const given = await givenTo(deps.prisma, pending, index);
    if (!given) break;
    room -= given.size;
    for (const { id } of described) if (given.has(id)) had.add(id);
  }
  const unjudged = room > 0 ? described.filter(({ id }) => !had.has(id)) : [];
  return { had, verdicts: await judge(deps.eventJudge, bot, event, unjudged) };
}

async function startChecked<T extends { id: string; name: string }, R>(
  deps: RoutineEventCheckDeps,
  pending: PendingArrival<T, R>,
  { had, verdicts }: Awaited<ReturnType<typeof checkArrival>>,
): Promise<void> {
  const { bot, routines } = pending.arrival;
  const starts = ({ id }: { id: string }) =>
    had.has(id) || (verdicts.has(id) && verdicts.get(id) !== false);
  if (!routines.matched.some(starts)) return;
  if (await spacePaused(deps.prisma, bot.spaceId)) {
    pending.outcome.paused = true;
    return;
  }
  await startOnce(deps, pending, (await routines.again()).filter(starts), verdicts);
}

/**
 * Gives the event to each of these routines that never had it, up to the limit of one event. Every
 * delivery names the routines it started, and an event's deliveries are numbered, so what counts is
 * what was delivered and not what a routine or its neighbours look like now. One that had the event
 * is only woken again, one whose own start failed still starts, and a delivery that took the same
 * number at the same moment moves the rest on to the next.
 */
async function startOnce<T extends { id: string; name: string }, R>(
  deps: RoutineEventCheckDeps,
  pending: PendingArrival<T, R>,
  routines: readonly DescribedRoutine<T>[],
  verdicts: Verdicts = new Map(),
): Promise<void> {
  const { arrival, outcome, unkeyed } = pending;
  const { key } = arrival.event;
  let room = arrival.routines.max ?? INBOUND_ROUTINE_MAX;
  let waiting = [...routines];
  for (let index = 0; waiting.length; index++) {
    const before = await givenTo(deps.prisma, pending, index);
    const starting = before
      ? waiting.filter(({ id }) => before.has(id))
      : waiting.slice(0, Math.max(room, 0));
    if (starting.length) {
      const unchecked = starting.flatMap(({ id, name, description }) =>
        description && verdicts.has(id) && verdicts.get(id) === undefined
          ? [{ name, description }]
          : [],
      );
      outcome.started.push(
        await arrival.start({
          routines: starting,
          idempotencyKey: key && eventDeliveryKey(key, index),
          ...(unchecked.length ? { note: uncheckedRoutinesNote(unchecked) } : {}),
        }),
      );
      if (!key) unkeyed.push(new Set(starting.map(({ id }) => id)));
    }
    const given = before ?? (await givenTo(deps.prisma, pending, index));
    if (!given) return;
    room -= given.size;
    waiting = waiting.filter(({ id }) => !given.has(id));
  }
}

/** Whether the event fits each routine's description, side by side; undefined without an answer. */
async function judge(
  eventJudge: RoutineEventJudge | undefined,
  bot: RoutineEventQuestion["bot"],
  { source, payload }: { source: JudgedSource; payload: Record<string, unknown> },
  routines: readonly DescribedRoutine<{ id: string }>[],
): Promise<Verdicts> {
  const event = JSON.stringify(payload);
  const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS[source]);
  return new Map(
    await Promise.all(
      routines.map(async ({ id, description = "" }) => {
        const fits =
          eventJudge && event.length <= EVENT_MAX_CHARS
            ? await bestEffort(
                "check routine event",
                withAbort(eventJudge.fits({ bot, description, event, signal }), signal),
              )
            : undefined;
        if (fits === undefined)
          getLogger().warn("routine event started unchecked", { source, routineId: id });
        if (fits === false)
          getLogger().info("routine event did not fit its description", { source, routineId: id });
        return [id, fits] as const;
      }),
    ),
  );
}

/** The event's delivery of this number; undefined when there is none. */
async function givenTo<T extends { id: string; name: string }>(
  prisma: Pick<PrismaClient, "message">,
  { arrival, unkeyed }: PendingArrival<T, unknown>,
  index: number,
): Promise<Delivered | undefined> {
  const { bot, event } = arrival;
  if (event.source === "watch" || !event.key) return unkeyed[index];
  const key = eventDeliveryKey(event.key, index);
  const message = await prisma.message.findFirst({
    where: {
      clientNonce: inboundDeliveryClientNonce(event.source, bot.id, key),
      thread: { OR: [{ botId: bot.id }, { memberBotId: bot.id, memberUserId: bot.userId }] },
    },
    select: { id: true, blocks: true },
  });
  if (!message) return undefined;
  const block = storedMessageBlocks(message).find((each) => each.kind === "delivery");
  return block?.routineIds ? new Set(block.routineIds) : EVERY_ROUTINE;
}
