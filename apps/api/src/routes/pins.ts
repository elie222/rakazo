import {
  listSidebarPins,
  pinSidebarPage,
  reorderSidebarPins,
  unpinSidebarPage,
} from "../content/sidebar-pins.js";
import type { RouterContext } from "./context.js";

export function pinsRoutes(ctx: RouterContext) {
  const { deps, authed } = ctx;
  return {
    pins: {
      list: authed.pins.list.handler(({ context }) => listSidebarPins(deps.prisma, context.actor)),
      pin: authed.pins.pin.handler(({ context, input }) =>
        pinSidebarPage(deps.prisma, context.actor, input.pageId, deps.events),
      ),
      unpin: authed.pins.unpin.handler(({ context, input }) =>
        unpinSidebarPage(deps.prisma, context.actor, input.pageId, deps.events),
      ),
      reorder: authed.pins.reorder.handler(({ context, input }) =>
        reorderSidebarPins(deps.prisma, context.actor, input.pinIds, deps.events),
      ),
    },
  };
}
