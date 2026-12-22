import {
  connectCloudAccount,
  disconnectCloudAccount,
  listCloudAccounts,
} from "../deployment/cloud-accounts.js";
import type { RouterContext } from "./context.js";

export function cloudAccountRoutes(ctx: RouterContext) {
  const { deps, authed } = ctx;
  return {
    cloudAccounts: {
      list: authed.cloudAccounts.list.handler(({ context }) =>
        listCloudAccounts(deps, context.actor),
      ),
      connect: authed.cloudAccounts.connect.handler(({ context, input }) =>
        connectCloudAccount(deps, context.actor, input, context.signal),
      ),
      disconnect: authed.cloudAccounts.disconnect.handler(({ context, input }) =>
        disconnectCloudAccount(deps, context.actor, input.provider, context.signal),
      ),
    },
  };
}
