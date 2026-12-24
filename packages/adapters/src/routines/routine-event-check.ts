import { randomUUID } from "node:crypto";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { recordSkippedEvent, skippedEventBefore } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { inboundDeliveryClientNonce } from "../webhooks/inbound-delivery.js";
import { storedRoutineFilter } from "./routine-triggers.js";

type EventOwner = { botId: string; spaceId: string; userId: string };

export type RoutineEventQuestion = { owner: EventOwner; description: string; event: string };

export interface RoutineEventJudge {
  /** Whether the event fits the description; undefined when it cannot tell. */
  fits(question: RoutineEventQuestion): Promise<boolean | undefined>;
}

type RoutineEventCheckDeps = {
  prisma: PrismaClient;
  eventJudge?: RoutineEventJudge;
  events: Partial<Pick<ThreadEvents, "publishSpaceChange">>;
};

/**
 * The routines, of those whose words and fields an event passes, whose description it also fits;
 * `max` counts these. An event that does not fit is saved for the routine's owner before it is
 * dropped. A check that fails or cannot tell starts the routine, as if it had no description.
 */
export async function routinesFittingEvent<T extends { id: string; eventFilters: unknown }>(
  deps: RoutineEventCheckDeps,
  owner: EventOwner,
  routines: readonly T[],
  event: { source: "webhook" | "email"; key: string | undefined; text: string },
  max: number,
): Promise<T[]> {
  const described = routines.map((routine) => ({
    routine,
    description: storedRoutineFilter(routine, event.source)?.description,
  }));
  if (!described.some(({ description }) => description)) return routines.slice(0, max);
  // The same key drops a redelivery of an event that already started its routines.
  const landed =
    event.key !== undefined &&
    (await deps.prisma.message.findFirst({
      where: {
        clientNonce: inboundDeliveryClientNonce(event.source, owner.botId, event.key),
        thread: {
          OR: [{ botId: owner.botId }, { memberBotId: owner.botId, memberUserId: owner.userId }],
        },
      },
      select: { id: true },
    }));
  if (landed) return routines.slice(0, max);

  const skips = async (routineId: string, description: string) => {
    const scope = { routineId, spaceId: owner.spaceId, userId: owner.userId };
    // An edited description judges a redelivered event anew.
    const key = `${description}\0${event.key ?? randomUUID()}`;
    if (
      event.key !== undefined &&
      (await bestEffort("find skipped routine event", skippedEventBefore(deps.prisma, scope, key)))
    )
      return true;
    const fits = await deps.eventJudge?.fits({ owner, description, event: event.text });
    if (fits !== false) return false;
    // Dropped only once its owner can see it.
    const saved = await bestEffort(
      "save skipped routine event",
      recordSkippedEvent(deps.prisma, scope, { key, text: event.text }, new Date()).then(
        () => true,
      ),
    );
    return saved === true;
  };
  const skipped = await Promise.all(
    described.map(({ routine, description }) =>
      description ? skips(routine.id, description) : false,
    ),
  );
  if (skipped.includes(true)) {
    await bestEffort(
      "publish skipped routine event",
      deps.events.publishSpaceChange?.(owner.spaceId, "runs"),
    );
  }
  // The check takes a while; a routine, bot or Space stopped meanwhile starts nothing.
  const active = await deps.prisma.routine.findMany({
    where: {
      id: { in: routines.map(({ id }) => id) },
      ...owner,
      active: true,
      bot: { archivedAt: null },
      space: { pausedAt: null },
    },
    select: { id: true },
  });
  const activeIds = new Set(active.map(({ id }) => id));
  return routines.filter(({ id }, at) => !skipped[at] && activeIds.has(id)).slice(0, max);
}
