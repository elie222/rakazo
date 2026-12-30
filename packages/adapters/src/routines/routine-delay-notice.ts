import type { NotificationProvider } from "@rakazo/adapter-kit";
import type { RoutineScheduleDelayEpisode } from "@rakazo/core";
import {
  ROUTINE_SCHEDULE_DELAY_COOLDOWN_MS,
  ROUTINE_SCHEDULE_DELAY_GRACE_MS,
  routineScheduleDelayAlerts,
} from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { routineHomeThreadId } from "./routine-thread.js";

const BATCH_LIMIT = 200;

export interface RoutineDelayNoticeDeps {
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "publishChatAlert">;
  notifications?: NotificationProvider;
  now?: () => number;
  graceMs?: number;
  cooldownMs?: number;
}

function formatDelay(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  return rem > 0 ? `${hours}h ${rem}m` : `${hours}h`;
}

/**
 * Periodic sweep running in the API process so overdue scheduled routines can
 * alert their owner even when the routine worker itself is stalled or offline.
 * Deduplicates notifications in memory per `(routineId, nextRunAt)` episode
 * and clears episode state once dispatch recovers.
 */
export function notifyDelayedRoutines(
  deps: RoutineDelayNoticeDeps,
): (signal?: AbortSignal) => Promise<void> {
  const graceMs = deps.graceMs ?? ROUTINE_SCHEDULE_DELAY_GRACE_MS;
  const cooldownMs = deps.cooldownMs ?? ROUTINE_SCHEDULE_DELAY_COOLDOWN_MS;
  let episodes = new Map<string, RoutineScheduleDelayEpisode>();

  return async (signal?: AbortSignal) => {
    if (signal?.aborted) return;
    if (!deps.notifications && !deps.events.publishChatAlert) return;

    const now = deps.now?.() ?? Date.now();
    const rows = await runAsSystem("find delayed routines", () =>
      deps.prisma.routine.findMany({
        where: {
          active: true,
          nextRunAt: { lte: new Date(now - graceMs) },
          bot: { archivedAt: null },
        },
        take: BATCH_LIMIT,
        orderBy: { nextRunAt: "asc" },
        select: {
          id: true,
          name: true,
          active: true,
          nextRunAt: true,
          userId: true,
          spaceId: true,
          botId: true,
          threadId: true,
          memberUserId: true,
        },
      }),
    );

    const byId = new Map(rows.map((row) => [row.id, row]));
    const { alerts, nextState } = routineScheduleDelayAlerts(
      rows.map((row) => ({
        id: row.id,
        name: row.name,
        active: row.active,
        nextRunAt: row.nextRunAt ? row.nextRunAt.getTime() : null,
      })),
      episodes,
      { now, graceMs, cooldownMs },
    );
    episodes = nextState;

    for (const alert of alerts) {
      if (signal?.aborted) return;
      const row = byId.get(alert.routineId);
      if (!row) continue;

      const threadId = await runAsSystem("resolve delayed routine thread", () =>
        routineHomeThreadId(deps.prisma, row),
      );
      if (!threadId) continue;

      const title = "Routine schedule delayed";
      const body = `Routine "${row.name}" is overdue by ${formatDelay(alert.delayedByMs)}.`;
      const alertPublishedAt = deps.events.publishChatAlert
        ? bestEffort(
            "publish delayed routine alert",
            deps.events
              .publishChatAlert(row.userId, {
                kind: "failure",
                title,
                body,
                spaceId: row.spaceId,
                botId: row.botId,
                threadId,
              })
              .then(() => new Date()),
          ).then((at) => at ?? null)
        : Promise.resolve(null);

      if (deps.notifications) {
        try {
          await deps.notifications.send(
            {
              kind: "failure",
              title,
              body,
              botId: row.botId,
              threadId,
              alertPublishedAt,
            },
            {
              operationId: "routine-delay-notice",
              traceId: `routine-delay-${alert.episodeKey}`,
            },
          );
        } catch (error) {
          getLogger().warn("delayed routine notification failed", {
            routineId: row.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      } else {
        await alertPublishedAt;
      }
    }
  };
}
