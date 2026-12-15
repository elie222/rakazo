import type { ConnectorTool } from "@rakazo/adapter-kit";
import type { WatchBinding } from "@rakazo/contracts";
import { TRANSFERRED_WATCH_ROUTE, WatchBindingSchema } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { personalOrOrganizationItemIn, usableMcpServerIn } from "@rakazo/db";
import { storedRoutineWatchState } from "./routine-mcp-watch.js";
import type { RoutineWatchTarget } from "./routine-watch.js";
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

// Pin the first route before sending arguments, even if the process dies during the call.
export async function pinWatchRoute(
  prisma: PrismaClient,
  routine: RoutineWatchTarget,
  scheduledAt: Date,
  binding: WatchBinding,
) {
  const watch = routine.watch as Prisma.InputJsonObject;
  const updated = await prisma.routine.updateMany({
    where: {
      id: routine.id,
      userId: routine.userId,
      active: true,
      nextRunAt: scheduledAt,
      watch: { equals: watch },
    },
    data: { watch: { ...watch, ...binding } },
  });
  if (!updated.count) throw new StaleWatch();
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
        personalOrOrganizationItemIn(routine),
        { OR: [{ allBots: true }, { assignments: { some: { botId, spaceId, userId } } }] },
      ],
      enabled: true,
      NOT: await usableMcpServerIn(prisma, routine),
    },
    select: { slug: true },
  });
  // The replacement action cannot identify the original separator. Both a slug
  // and an action can contain "__", so every matching hidden prefix matters.
  return blocked.some(({ slug }) => tool.startsWith(`mcp__${slug}__`));
}
