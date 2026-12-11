import { requireAdmin } from "../auth/admins.js";
import type { RouterContext } from "../routes/context.js";
import { createUpdaterClient } from "./updater-client.js";

export function updaterRoutes({ deps, authed }: RouterContext) {
  const updater = createUpdaterClient({
    updaterUrl: deps.env?.updaterUrl,
    updaterToken: deps.env?.updaterToken,
    revision: deps.env?.gitSha,
  });

  return {
    status: authed.updater.status.handler(async ({ context }) => {
      await requireAdmin(deps, context.actor.userId);
      return updater.status();
    }),
    check: authed.updater.check.handler(async ({ context }) => {
      await requireAdmin(deps, context.actor.userId);
      return updater.check();
    }),
    apply: authed.updater.apply.handler(async ({ context }) => {
      await requireAdmin(deps, context.actor.userId);
      return updater.apply();
    }),
  };
}
