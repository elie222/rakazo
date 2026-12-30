import {
  listSidebarPins,
  pinSidebarTarget,
  reorderSidebarPins,
  unpinSidebarTarget,
} from "../content/sidebar-pins.js";
import type { RouterContext } from "./context.js";

export function pinsRoutes(ctx: RouterContext) {
  const { deps, authed } = ctx;
  return {
    pins: {
      list: authed.pins.list.handler(({ context, input }) =>
        listSidebarPins(deps.prisma, context.actor, {
          includeCollections: input?.includeCollections,
        }),
      ),
      pin: authed.pins.pin.handler(({ context, input }) =>
        pinSidebarTarget(deps.prisma, context.actor, input, deps.events),
      ),
      unpin: authed.pins.unpin.handler(({ context, input }) =>
        unpinSidebarTarget(deps.prisma, context.actor, input, deps.events),
      ),
      reorder: authed.pins.reorder.handler(({ context, input }) =>
        reorderSidebarPins(deps.prisma, context.actor, input.pinIds, deps.events),
      ),
    },
  };
}
