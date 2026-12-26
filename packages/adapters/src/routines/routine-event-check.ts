import type { DescribedRoutine } from "@rakazo/core";
import { INBOUND_ROUTINE_MAX, withAbort } from "@rakazo/core";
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

export type RoutineEventCheckDeps = {
  prisma: Pick<PrismaClient, "message" | "space">;
  eventJudge?: RoutineEventJudge;
};

/** Every kind of event but a Git one, whose routines take no description. */
type JudgedSource = Exclude<InboundSource, "github"> | "watch";

/** Senders often give up after 5 seconds and send again, and whoever caused a Space event waits. */
const CHECK_TIMEOUT_MS: Record<JudgedSource, number> = {
  webhook: 4_000,
  app_trigger: 4_000,
  space_event: 4_000,
  messaging: 20_000,
  email: 20_000,
  watch: 20_000,
};

/** The longest event a check reads, above what a webhook may send. */
const EVENT_MAX_CHARS = 100_000;

/** Routines that start together: one delivery, under its own key. */
export type RoutineBatch<T> = {
  routines: T[];
  idempotencyKey: string | undefined;
  /** Said to the run between its routines and the event. */
  note?: string;
};

/**
 * Starts the routines an event is for; every kind of event a description can narrow passes here.
 * Routines without a description start at once. The others follow as a delivery of their own once
 * the event was checked against theirs: one it does not fit starts nothing, and a check that fails
 * or cannot tell starts the routine with a note that says so. The event is only ever judged, so
 * its text decides whether a routine starts and never what it does.
 */
export async function startRoutinesForEvent<T extends { id: string; name: string }, R>(
  deps: RoutineEventCheckDeps,
  bot: RoutineEventQuestion["bot"],
  event: { source: JudgedSource; key?: string | undefined; payload: Record<string, unknown> },
  routines: {
    matched: readonly DescribedRoutine<T>[];
    /** Looks them up again: a check takes a while, and one turned off meanwhile starts nothing. */
    again: () => Promise<readonly DescribedRoutine<T>[]>;
    max?: number;
  },
  start: (batch: RoutineBatch<DescribedRoutine<T>>) => Promise<R>,
): Promise<{ started: R[]; paused: boolean }> {
  const { matched, again, max = INBOUND_ROUTINE_MAX } = routines;
  const plain = matched.filter((routine) => !routine.description);
  const described = matched.filter((routine) => routine.description);
  const started: R[] = [];
  if (plain.length) {
    started.push(await start({ routines: plain.slice(0, max), idempotencyKey: event.key }));
  }
  if (!described.length) return { started, paused: false };

  // Apart from the key of the routines that just started, so neither delivery hides the other.
  const idempotencyKey = event.key && plain.length ? `described\0${event.key}` : event.key;
  if (idempotencyKey && (await delivered(deps.prisma, event.source, bot, idempotencyKey))) {
    // Sent again after its run started: nothing to judge, the repeat only wakes that run.
    started.push(await start({ routines: described.slice(0, max), idempotencyKey }));
    return { started, paused: false };
  }
  const verdicts = await judge(deps.eventJudge, bot, event, described);
  if (![...verdicts.values()].some((fits) => fits !== false)) return { started, paused: false };
  if (await spacePaused(deps.prisma, bot.spaceId)) return { started, paused: true };
  const starting = (await again())
    .filter(({ id }) => verdicts.has(id) && verdicts.get(id) !== false)
    .slice(0, max);
  if (!starting.length) return { started, paused: false };
  const unchecked = starting.flatMap(({ id, name, description }) =>
    description && verdicts.get(id) === undefined ? [{ name, description }] : [],
  );
  started.push(
    await start({
      routines: starting,
      idempotencyKey,
      ...(unchecked.length ? { note: uncheckedRoutinesNote(unchecked) } : {}),
    }),
  );
  return { started, paused: false };
}

/** Whether the event fits each routine's description, side by side; undefined without an answer. */
async function judge(
  eventJudge: RoutineEventJudge | undefined,
  bot: RoutineEventQuestion["bot"],
  { source, payload }: { source: JudgedSource; payload: Record<string, unknown> },
  routines: readonly DescribedRoutine<{ id: string }>[],
): Promise<Map<string, boolean | undefined>> {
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
