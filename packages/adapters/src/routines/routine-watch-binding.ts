import type { ConnectorTool } from "@rakazo/adapter-kit";
import type { WatchBinding } from "@rakazo/contracts";
import { TRANSFERRED_WATCH_ROUTE, WatchBindingSchema } from "@rakazo/contracts";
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
  if (transferredToolWatch(routine.watch)) return { routeKey: TRANSFERRED_WATCH_ROUTE };
  const state = storedRoutineWatchState(routine);
  if (state?.installId || state?.routeKey) return WatchBindingSchema.parse(state);
  return WatchBindingSchema.parse(routine.watch);
}

// Keep routing identity private. A catalog revision can change without moving the tool.
export function watchRouteKey(route: ConnectorTool["route"]) {
  if (!route || route.connectorId === "installed") return undefined;
  return sha256(
    JSON.stringify([route.connectorId, route.resourceId, route.connectionId, route.toolName]),
  );
}
