import type { DescribedRoutine } from "@rakazo/core";
import { INBOUND_ROUTINE_MAX, mapAtMost, withAbort } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { spacePaused } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { InboundSource } from "../webhooks/inbound-delivery.js";
import { describedDeliveryKey, inboundDeliveryClientNonce } from "../webhooks/inbound-delivery.js";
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

/**
 * Starts the routines the events of one save or delivery are for; every kind of event a description
 * can narrow passes here. Routines without a description start at once, in the events' order. The
 * others follow in deliveries of their own once their events were checked, side by side: an event
 * that does not fit starts nothing, and a check that fails or cannot tell starts the routine with a
 * note that says so. An event is only ever judged, so its text decides whether a routine starts and
 * never what it does. `checkLater` takes over the checks, for a caller that does not wait for them.
 */
export async function startRoutinesForEvents<T extends { id: string; name: string }, R>(
  deps: RoutineEventCheckDeps,
  arrivals: readonly RoutineArrival<T, R>[],
  checkLater?: (check: () => Promise<void>) => Promise<void>,
): Promise<ArrivalOutcome<R>[]> {
  const pending = arrivals.map((arrival) => ({
    arrival,
    outcome: { started: [], paused: false } as ArrivalOutcome<R>,
  }));
  for (const { arrival, outcome } of pending) {
    const { matched, max = INBOUND_ROUTINE_MAX } = arrival.routines;
    const plain = matched.filter((routine) => !routine.description);
    if (!plain.length) continue;
    outcome.started.push(
      await arrival.start({ routines: plain.slice(0, max), idempotencyKey: arrival.event.key }),
    );
  }
  const described = pending.filter(({ arrival }) => needsEventCheck(arrival));
  const check = async () => {
    const verdicts = await mapAtMost(EVENTS_CHECKED_AT_ONCE, described, ({ arrival }) =>
      checkArrival(deps, arrival),
    );
    for (const [index, { arrival, outcome }] of described.entries()) {
      await startChecked(deps, arrival, verdicts[index], outcome);
    }
  };
  if (described.length) await (checkLater ? checkLater(check) : check());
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

type Verdicts = Map<string, boolean | undefined>;

const describedKey = ({ event }: { event: { key?: string | undefined } }) =>
  event.key && describedDeliveryKey(event.key);

/** The answer for each described routine; undefined when their run for this event already exists. */
async function checkArrival<T extends { id: string; name: string }>(
  deps: RoutineEventCheckDeps,
  arrival: RoutineArrival<T, unknown>,
): Promise<Verdicts | undefined> {
  const { bot, event, routines } = arrival;
  const key = describedKey(arrival);
  if (key && (await delivered(deps.prisma, event.source, bot, key))) return undefined;
  const described = routines.matched.filter((routine) => routine.description);
  return judge(deps.eventJudge, bot, event, described);
}

async function startChecked<T extends { id: string; name: string }, R>(
  deps: RoutineEventCheckDeps,
  arrival: RoutineArrival<T, R>,
  verdicts: Verdicts | undefined,
  outcome: ArrivalOutcome<R>,
): Promise<void> {
  const { bot, routines, start } = arrival;
  const { matched, again, max = INBOUND_ROUTINE_MAX } = routines;
  const idempotencyKey = describedKey(arrival);
  if (!verdicts) {
    // Sent again after its run started: nothing to judge, the repeat only wakes that run.
    const described = matched.filter((routine) => routine.description);
    outcome.started.push(await start({ routines: described.slice(0, max), idempotencyKey }));
    return;
  }
  if (![...verdicts.values()].some((fits) => fits !== false)) return;
  if (await spacePaused(deps.prisma, bot.spaceId)) {
    outcome.paused = true;
    return;
  }
  const starting = (await again())
    .filter(({ id }) => verdicts.has(id) && verdicts.get(id) !== false)
    .slice(0, max);
  if (!starting.length) return;
  const unchecked = starting.flatMap(({ id, name, description }) =>
    description && verdicts.get(id) === undefined ? [{ name, description }] : [],
  );
  outcome.started.push(
    await start({
      routines: starting,
      idempotencyKey,
      ...(unchecked.length ? { note: uncheckedRoutinesNote(unchecked) } : {}),
    }),
  );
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

async function delivered(
  prisma: Pick<PrismaClient, "message">,
  source: JudgedSource,
  bot: RoutineEventQuestion["bot"],
  key: string,
): Promise<boolean> {
  if (source === "watch") return false;
  const message = await prisma.message.findFirst({
    where: {
      clientNonce: inboundDeliveryClientNonce(source, bot.id, key),
      thread: { OR: [{ botId: bot.id }, { memberBotId: bot.id, memberUserId: bot.userId }] },
    },
    select: { id: true },
  });
  return message !== null;
}
