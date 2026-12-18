import {
  beginAccountComputerSignIn,
  completeAccountComputerSignIn,
  getAccountComputerSettings,
  getComputerProviderSettings,
  updateAccountComputerSettings,
  updateComputerProviderSettings,
} from "../computers/computer-provider-config.js";
import type { RouterContext } from "./context.js";

export function computerProviderRoutes(ctx: RouterContext) {
  const { deps, authed } = ctx;
  return {
    computerProvider: {
      get: authed.computerProvider.get.handler(({ context }) =>
        getComputerProviderSettings(deps, context.actor),
      ),
      update: authed.computerProvider.update.handler(({ context, input }) =>
        updateComputerProviderSettings(deps, context.actor, input),
      ),
      account: {
        get: authed.computerProvider.account.get.handler(({ context }) =>
          getAccountComputerSettings(deps, context.actor),
        ),
        update: authed.computerProvider.account.update.handler(({ context, input }) =>
          updateAccountComputerSettings(deps, context.actor, input),
        ),
        signIn: {
          begin: authed.computerProvider.account.signIn.begin.handler(({ context, input }) =>
            beginAccountComputerSignIn(deps, context.actor, input.provider),
          ),
          complete: authed.computerProvider.account.signIn.complete.handler(({ context, input }) =>
            completeAccountComputerSignIn(deps, context.actor, input),
          ),
        },
      },
    },
  };
}
