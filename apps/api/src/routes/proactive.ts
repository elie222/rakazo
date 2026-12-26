import { ClientError } from "@rakazo/core";
import type { RouterContext } from "./context.js";
export function proactiveRoutes({ authed, deps }: RouterContext) {
  function service() {
    if (!deps.proactive)
      throw new ClientError("NOT_FOUND", "Personal suggestions are unavailable.");
    return deps.proactive;
  }
  return {
    proactive: {
      options: authed.proactive.options.handler(({ context, input }) =>
        service().options(context.actor, input),
      ),
      enable: authed.proactive.enable.handler(({ context, input }) =>
        service().enable(context.actor, input),
      ),
      list: authed.proactive.list.handler(({ context, input }) =>
        service().list(context.actor, input),
      ),
      calendars: authed.proactive.calendars.handler(({ context, input }) =>
        service().calendars(context.actor, input),
      ),
      connect: authed.proactive.connect.handler(({ context, input }) =>
        service().connect(context.actor, input),
      ),
      open: authed.proactive.open.handler(({ context, input }) =>
        service().open(context.actor, input),
      ),
      change: authed.proactive.change.handler(({ context, input }) =>
        service().change(context.actor, input),
      ),
    },
  };
}
