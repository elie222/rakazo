import { sandboxKindCapabilities } from "@rakazo/adapters";
import { localSizingAllowed } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import {
  assertCanChangeBot,
  assertCanChangeLockedBot,
  deploymentModelChangesScope,
  Prisma,
  readLocalComputerResources,
} from "@rakazo/db";
import type { RouterContext } from "../routes/context.js";

/** Local computer resource settings for a bot's own computer. */
export function computerLocalResourceRoutes({ deps, authed, repos }: RouterContext) {
  const localComputerStackEnabled = () => Boolean(deps.env.desktopHostChoiceEnabled);
  const localSizing = () => deps.sandbox.describe?.("primary").capabilities?.localSizing;
  return {
    localResources: authed.computer.localResources.handler(async ({ context, input }) => {
      if (!localComputerStackEnabled()) return null;
      const bot = await repos.getBot(context.actor, input.botId);
      await assertCanChangeBot(deps.prisma, context.actor, bot);
      const computer = bot.computer;
      if (
        bot.computerSwitching ||
        !computer ||
        computer.scope !== "dedicated" ||
        bot.computerId !== computer.id ||
        sandboxKindCapabilities(computer.kind).localResources !== true
      )
        return null;
      const { defaults, override } = await readLocalComputerResources(
        deps.prisma,
        {
          id: computer.id,
          scope: computer.scope,
        },
        localSizing(),
      );
      return { defaults, override };
    }),
    setLocalResources: authed.computer.setLocalResources.handler(async ({ context, input }) => {
      if (!localComputerStackEnabled())
        throw new ClientError("FORBIDDEN", "Local computer resources are unavailable.");
      const bot = await repos.getBot(context.actor, input.botId);
      await assertCanChangeBot(deps.prisma, context.actor, bot);
      if (bot.computerSwitching)
        throw new ClientError(
          "CONFLICT",
          "Wait for the computer switch to finish before changing local resources.",
        );
      const computer = bot.computer;
      if (computer?.scope !== "dedicated" || bot.computerId !== computer.id)
        throw new ClientError(
          "BAD_REQUEST",
          "Local computer resources are available only for a bot's own computer.",
        );
      if (sandboxKindCapabilities(computer.kind).localResources !== true)
        throw new ClientError("BAD_REQUEST", "This computer does not support local resources.");
      if (input.resources !== null && !localSizingAllowed(input.resources, localSizing()))
        throw new ClientError(
          "BAD_REQUEST",
          "Those local computer resources are not supported on this computer.",
        );
      const updated = await deps.prisma.$transaction(async (tx) => {
        // Edit access may have been removed since the check above.
        await assertCanChangeLockedBot(tx, context.actor, bot.id);
        return tx.bot.updateMany({
          where: {
            id: bot.id,
            spaceId: context.actor.spaceId,
            archivedAt: null,
            computerId: computer.id,
            computerSwitching: false,
            computer: { id: computer.id, scope: "dedicated", kind: computer.kind },
          },
          data: {
            localResources:
              input.resources === null ? Prisma.DbNull : (input.resources as Prisma.InputJsonValue),
          },
        });
      });
      if (updated.count !== 1)
        throw new ClientError("CONFLICT", "The bot's computer changed. Refresh and try again.");
      await deps.events.publishSpaceChange?.(context.actor.spaceId, "localResources");
      // The owner's desktop may be showing the after-restart estimate from another Space.
      await deps.events.publishSpaceChange?.(deploymentModelChangesScope, "computerUpdates");
      return { ok: true as const };
    }),
  };
}
