import type { ConnectorTool } from "@rakazo/adapter-kit";
import type { WatchBinding } from "@rakazo/contracts";
import { TRANSFERRED_WATCH_ROUTE, WatchBindingSchema } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { mcpServerIn, usableMcpServerIn } from "@rakazo/db";
import { storedRoutineWatchState } from "./routine-mcp-watch.js";
import type { RoutineWatchTarget } from "./routine-watch.js";
import { RoutineWatchRetry } from "./routine-watch-errors.js";
import { sha256 } from "./routine-watch-reading.js";

export const TRANSFERRED_WATCH_ERROR =
  "The new owner must choose a different tool or replace the trigger before resuming this routine.";

export function transferredToolWatch(watch: unknown) {
  return WatchBindingSchema.safeParse(watch).data?.routeKey === TRANSFERRED_WATCH_ROUTE;
}

// A schedule edit can reset the reading without changing which tool is watched.
export function watchBinding(
  routine: Pick<RoutineWatchTarget, "id" | "watch" | "watchState">,
): WatchBinding {
  const saved = WatchBindingSchema.parse(routine.watch);
  if (saved.installId || saved.routeKey) return saved;
  const state = storedRoutineWatchState(routine);
  return state ? WatchBindingSchema.parse(state) : saved;
}

// Keep routing identity private. A catalog revision can change without moving the tool.
export function watchRouteKey(route: ConnectorTool["route"]) {
  if (!route || route.connectorId === "installed") return undefined;
  return sha256(
    JSON.stringify([route.connectorId, route.resourceId, route.connectionId, route.toolName]),
  );
}

export class StaleWatch extends Error {}

export function scheduledWatch(routine: RoutineWatchTarget, scheduledAt: Date) {
  return {
    id: routine.id,
    spaceId: routine.spaceId,
    botId: routine.botId,
    userId: routine.userId,
    active: true,
    nextRunAt: scheduledAt,
    watch: { equals: routine.watch as Prisma.InputJsonObject },
  };
}

export async function requireCurrentWatch(
  prisma: PrismaClient,
  routine: RoutineWatchTarget,
  scheduledAt?: Date,
) {
  if (!scheduledAt) return;
  const current = await prisma.routine
    .findUnique({
      where: scheduledWatch(routine, scheduledAt),
      select: { id: true },
    })
    .catch(() => {
      throw new RoutineWatchRetry();
    });
  if (!current) throw new StaleWatch();
}

// Pin the first route before sending arguments, even if the process dies during the call.
export async function pinWatchRoute(
  prisma: PrismaClient,
  routine: RoutineWatchTarget,
  scheduledAt: Date,
  binding: WatchBinding,
) {
  const watch = routine.watch as Prisma.InputJsonObject;
  const pinned = { ...watch, ...binding };
  const updated = await prisma.routine.updateMany({
    where: scheduledWatch(routine, scheduledAt),
    data: { watch: pinned },
  });
  if (!updated.count) throw new StaleWatch();
  // Fence completion against the binding this check just committed.
  routine.watch = pinned;
}

// A personal server wins slug collisions. If policy hides it, a saved name must
// never send the watch's arguments to the shared server that takes its place.
export async function blockedMcpWatch(
  prisma: PrismaClient,
  routine: RoutineWatchTarget,
  tool: string,
) {
  if (!tool.startsWith("mcp__")) return false;
  const { botId, spaceId, userId } = routine;
  const blocked = await prisma.mcpServer.findMany({
    where: {
      AND: [
        mcpServerIn(routine),
        { OR: [{ allBots: true }, { assignments: { some: { botId, spaceId, userId } } }] },
      ],
      enabled: true,
      NOT: await usableMcpServerIn(prisma, routine),
    },
    select: { id: true, slug: true },
  });
  // The replacement action cannot identify the original separator. Both a slug
  // and an action can contain "__", so every matching hidden prefix matters.
  const { routeKey } = watchBinding(routine);
  if (!routeKey) return blocked.some(({ slug }) => tool.startsWith(`mcp__${slug}__`));
  // A renamed server still owns the pinned route. Try each possible action suffix.
  for (let i = tool.indexOf("__", 5); i !== -1; i = tool.indexOf("__", i + 1)) {
    const toolName = tool.slice(i + 2);
    if (
      blocked.some(
        ({ id }) => watchRouteKey({ connectorId: "mcp", resourceId: id, toolName }) === routeKey,
      )
    )
      return true;
  }
  return false;
}
