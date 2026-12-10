import type { JobPublisher } from "@rakazo/adapter-kit";
import { routineWakeupJob } from "@rakazo/adapter-kit";
import type { McpEventSubscription, PrismaClient } from "@rakazo/db";
import { JsonColumnMismatchError, spacePaused } from "@rakazo/db";
import type * as z from "zod";
import { redactConnectorPayload } from "../integrations/connector-safety.js";
import type { McpEventClient } from "../mcp/events/event-client.js";
import {
  MAX_PENDING_DELIVERIES,
  mcpEventHash,
  subscriptionMatches,
} from "../mcp/events/event-client.js";
import type { eventDelivery } from "../mcp/events/event-protocol.js";
import { PUSHED_RUN_GAP_MS, storedMcpWatchState } from "./routine-mcp-watch.js";
import { parseRoutineWatch } from "./routine-watch.js";

type McpEventDeliveryDeps = {
  prisma: PrismaClient;
  jobs: Pick<JobPublisher, "enqueue">;
  mcpEvents: Pick<McpEventClient, "credentialValues">;
};

/**
 * What became of a signed delivery: `accepted` and `ignored` are answered 2xx so the sender stops,
 * `busy` asks it to retry later. `ignored` covers a routine that is gone, off, or now watching
 * something else; the subscription sweep unsubscribes those.
 */
type McpEventDeliveryResult = "accepted" | "duplicate" | "ignored" | "busy";

/**
 * Keeps a pushed event for its routine's check and wakes the routine: at once, or when the gap after
 * its last run ends (PUSHED_RUN_GAP_MS). The check reads it like
 * a polled event, so it passes the same condition, authorization and untrusted-payload note. The
 * event's payload is redacted of the server's credentials before it is stored, as a poll's is.
 */
export async function acceptMcpEventDelivery(
  deps: McpEventDeliveryDeps,
  subscription: Pick<
    McpEventSubscription,
    | "id"
    | "routineId"
    | "spaceId"
    | "userId"
    | "botId"
    | "serverId"
    | "eventName"
    | "eventArguments"
  >,
  delivery: z.infer<typeof eventDelivery>,
  now = new Date(),
): Promise<McpEventDeliveryResult> {
  if (!subscription.routineId || delivery.name !== subscription.eventName) return "ignored";
  const scope = {
    spaceId: subscription.spaceId,
    userId: subscription.userId,
    botId: subscription.botId,
  };
  const routine = await deps.prisma.routine.findFirst({
    where: { id: subscription.routineId, ...scope, active: true, bot: { archivedAt: null } },
    select: { id: true, watch: true, watchState: true },
  });
  const event = parseRoutineWatch(routine?.watch)?.mcpEvent;
  if (!routine || !event || !subscriptionMatches(subscription, scope, event)) return "ignored";
  // A paused Space takes no work; its events are dropped as a bot webhook's are.
  if (await spacePaused(deps.prisma, subscription.spaceId)) return "ignored";
  const eventHash = mcpEventHash(delivery.eventId);
  if (seenBefore(routine, eventHash)) return "duplicate";
  const data = JSON.stringify(
    redactConnectorPayload(
      delivery.data,
      await deps.mcpEvents.credentialValues(scope, subscription.serverId),
    ),
  );
  let wakeAt = now;
  const result = await deps.prisma
    .$transaction(async (tx) => {
      const waiting = await tx.mcpEventDelivery.count({
        where: { subscriptionId: subscription.id },
      });
      if (waiting >= MAX_PENDING_DELIVERIES) return "busy" as const;
      const kept = await tx.mcpEventDelivery.createMany({
        data: [
          {
            subscriptionId: subscription.id,
            routineId: routine.id,
            spaceId: subscription.spaceId,
            userId: subscription.userId,
            eventHash,
            timestamp: delivery.timestamp,
            data,
          },
        ],
        skipDuplicates: true,
      });
      if (kept.count === 0) return "duplicate" as const;
      const timing = await tx.routine.findUnique({
        where: { id: routine.id },
        select: { lastRunAt: true, nextRunAt: true },
      });
      // At once, unless the routine ran within the gap: then when the gap ends, with the others.
      const gapEnds = (timing?.lastRunAt?.getTime() ?? 0) + PUSHED_RUN_GAP_MS;
      wakeAt = new Date(Math.max(now.getTime(), gapEnds));
      // A new nextRunAt voids a check already under way, which reread nothing kept after it.
      if (timing?.nextRunAt?.getTime() === wakeAt.getTime())
        wakeAt = new Date(wakeAt.getTime() + 1);
      const woken = await tx.routine.updateMany({
        where: { id: routine.id, userId: subscription.userId, active: true },
        data: { nextRunAt: wakeAt },
      });
      // Turned off meanwhile: keep nothing for a routine that will not read it.
      if (woken.count !== 1) throw new RoutineStopped();
      return "accepted" as const;
    })
    .catch((error: unknown) => {
      if (error instanceof RoutineStopped) return "ignored" as const;
      throw error;
    });
  if (result === "accepted") await deps.jobs.enqueue(routineWakeupJob(routine.id, wakeAt));
  return result;
}

class RoutineStopped extends Error {}

function seenBefore(routine: { id: string; watchState: unknown }, eventHash: string) {
  try {
    return storedMcpWatchState(routine)?.mcp?.seen.includes(eventHash) === true;
  } catch (error) {
    // The check reports a corrupt state; the event is kept for it.
    if (error instanceof JsonColumnMismatchError) return false;
    throw error;
  }
}
