import { randomUUID } from "node:crypto";
import { withAbort } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { recordSkippedEvent, skippedEventBefore } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { inboundDeliveryClientNonce } from "../webhooks/inbound-delivery.js";
import { uncheckedRoutinesNote } from "./routine-event-check.prompt.js";
import { storedRoutineFilter } from "./routine-triggers.js";

type EventOwner = { botId: string; spaceId: string; userId: string };
type DescribedSource = "webhook" | "email";
type StoredRoutine = { id: string; name: string; eventFilters: unknown };

export type RoutineEventQuestion = {
  owner: EventOwner;
  description: string;
  event: string;
  signal: AbortSignal;
};

export interface RoutineEventJudge {
  /** Whether the event fits the description; undefined when it cannot tell. */
  fits(question: RoutineEventQuestion): Promise<boolean | undefined>;
}

type RoutineEventCheckDeps = {
  prisma: PrismaClient;
  eventJudge?: RoutineEventJudge;
  events: Partial<Pick<ThreadEvents, "publishSpaceChange">>;
};

/** A webhook's sender waits for the answer and often gives up after 5 seconds; a mail relay waits. */
const CHECK_TIMEOUT_MS = { webhook: 4_000, email: 20_000 };

/** The routines a source's event starts at once, apart from those it is checked for first. */
export function splitDescribedRoutines<T extends StoredRoutine>(
  routines: readonly T[],
  source: DescribedSource,
) {
  const described = (routine: T) => Boolean(storedRoutineFilter(routine, source)?.description);
  return {
    plain: routines.filter((routine) => !described(routine)),
    described: routines.filter(described),
  };
}

/** An event's fields a line each, as its owner reads them. */
const readableEvent = (payload: Record<string, unknown>) =>
  Object.entries(payload)
    .map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`)
    .join("\n");

/**
 * Those of the described routines whose description an event fits, up to `max`, as a delivery of
 * their own. An event that does not fit is saved for the routine's owner before it is dropped. A
 * check that fails or cannot tell starts the routine, with a note that says so.
 */
export async function routinesFittingEvent<T extends StoredRoutine>(
  deps: RoutineEventCheckDeps,
  owner: EventOwner,
  routines: readonly T[],
  event: {
    source: DescribedSource;
    key: string | undefined;
    /** What the routine's run reads. */
    payload: Record<string, unknown>;
  },
  max: number,
): Promise<{ routines: T[]; idempotencyKey: string | undefined; note?: string }> {
  // Apart from the key of the routines started without a check, so neither hides the other's.
  const idempotencyKey = event.key && `described\0${event.key}`;
  if (!routines.length) return { routines: [], idempotencyKey };
  // Delivered again under the same key, a repeat only wakes the run it already started.
  const landed =
    idempotencyKey !== undefined &&
    (await deps.prisma.message.findFirst({
      where: {
        clientNonce: inboundDeliveryClientNonce(event.source, owner.botId, idempotencyKey),
        thread: {
          OR: [{ botId: owner.botId }, { memberBotId: owner.botId, memberUserId: owner.userId }],
        },
      },
      select: { id: true },
    }));
  if (landed) return { routines: routines.slice(0, max), idempotencyKey };

  const text = JSON.stringify(event.payload);
  const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS[event.source]);
  const check = async (routine: T): Promise<"fits" | "skipped" | "unchecked"> => {
    const description = storedRoutineFilter(routine, event.source)?.description ?? "";
    const scope = { routineId: routine.id, spaceId: owner.spaceId, userId: owner.userId };
    // An edited description judges a redelivered event anew.
    const key = `${description}\0${event.key ?? randomUUID()}`;
    if (
      event.key !== undefined &&
      (await bestEffort("find skipped routine event", skippedEventBefore(deps.prisma, scope, key)))
    )
      return "skipped";
    const question = { owner, description, event: text, signal };
    const fits =
      deps.eventJudge &&
      (await bestEffort(
        "check routine event",
        withAbort(deps.eventJudge.fits(question), signal, "Routine event check timed out."),
      ));
    if (fits === undefined) {
      getLogger().warn("routine event started unchecked", { routineId: routine.id });
      return "unchecked";
    }
    if (fits) return "fits";
    // Dropped only once its owner can see it.
    const saved = await bestEffort(
      "save skipped routine event",
      recordSkippedEvent(
        deps.prisma,
        scope,
        { key, text: readableEvent(event.payload) },
        new Date(),
      ).then(() => true),
    );
    return saved ? "skipped" : "fits";
  };
  const results = new Map(
    await Promise.all(routines.map(async (routine) => [routine.id, await check(routine)] as const)),
  );
  if ([...results.values()].includes("skipped")) {
    await bestEffort(
      "publish skipped routine event",
      deps.events.publishSpaceChange?.(owner.spaceId, "runs"),
    );
  }
  // The check takes a while; a routine, trigger, bot or Space stopped meanwhile starts nothing.
  const active = await deps.prisma.routine.findMany({
    where: {
      id: { in: routines.map(({ id }) => id) },
      ...owner,
      active: true,
      ...(event.source === "webhook" ? { webhookEnabled: true } : { emailSenders: { not: null } }),
      bot: { archivedAt: null },
      space: { pausedAt: null },
    },
    select: { id: true },
  });
  const activeIds = new Set(active.map(({ id }) => id));
  const starting = routines
    .filter(({ id }) => results.get(id) !== "skipped" && activeIds.has(id))
    .slice(0, max);
  const unchecked = starting.filter(({ id }) => results.get(id) === "unchecked");
  return {
    routines: starting,
    idempotencyKey,
    ...(unchecked.length
      ? {
          note: uncheckedRoutinesNote(
            unchecked.map((routine) => ({
              name: routine.name,
              description: storedRoutineFilter(routine, event.source)?.description ?? "",
            })),
          ),
        }
      : {}),
  };
}
