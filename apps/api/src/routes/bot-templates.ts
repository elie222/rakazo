import { botTemplatesChangesScope } from "@rakazo/db";
import { managedAppCatalog } from "../account/onboarding.js";
import { requireAdmin } from "../auth/admins.js";
import {
  botIsListed,
  botTemplateSharing,
  listBotTemplateShares,
  reviewBotTemplateShare,
  shareBotTemplate,
  unshareBotTemplate,
} from "../bots/bot-template-shares.js";
import { createBotFromTemplate, listBotTemplates } from "../bots/bot-templates.js";
import type { RouterDeps } from "../router.js";
import type { RouterContext } from "./context.js";

/**
 * Runs a change that hides or removes a bot, and tells every client to read the templates again
 * when that bot was listed as one.
 */
export async function signalBotTemplatesIfListed<T>(
  deps: Pick<RouterDeps, "prisma" | "events">,
  botId: string,
  change: () => Promise<T>,
): Promise<T> {
  const listed = await botIsListed(deps.prisma, botId);
  const result = await change();
  if (listed) void deps.events?.publishSpaceChange?.(botTemplatesChangesScope, "botTemplates");
  return result;
}

/** Bot templates: the built-in ones, and bots people on this server share once an admin approves. */
export function botTemplateRoutes(ctx: RouterContext) {
  const { deps, agentImportServices, authed } = ctx;
  // Everyone on the server reads the listing, and admins the queue, so the signal is server-wide.
  const templatesChanged = () =>
    void deps.events?.publishSpaceChange?.(botTemplatesChangesScope, "botTemplates");
  return {
    templates: authed.bots.templates.handler(async ({ context }) =>
      listBotTemplates(agentImportServices, context.actor),
    ),
    // Like an import, the bot starts inert: no intro run, and its routines are paused.
    createFromTemplate: authed.bots.createFromTemplate.handler(async ({ context, input }) =>
      createBotFromTemplate(
        agentImportServices,
        () => managedAppCatalog(deps.connectors, context.actor, "bots.createFromTemplate"),
        context.actor,
        input,
        context.signal,
      ),
    ),
    templateSharing: authed.bots.templateSharing.handler(async ({ context, input }) =>
      botTemplateSharing(deps.prisma, context.actor, input.botId),
    ),
    shareTemplate: authed.bots.shareTemplate.handler(async ({ context, input }) => {
      const share = await shareBotTemplate(
        { prisma: deps.prisma, adminEmails: deps.env.adminEmails ?? [] },
        context.actor,
        input,
      );
      templatesChanged();
      return share;
    }),
    unshareTemplate: authed.bots.unshareTemplate.handler(async ({ context, input }) => {
      const result = await unshareBotTemplate(deps.prisma, context.actor, input.botId);
      templatesChanged();
      return result;
    }),
    templateShares: authed.bots.templateShares.handler(async ({ context, input }) => {
      await requireAdmin(deps, context.actor.userId);
      return listBotTemplateShares(deps.prisma, input.status);
    }),
    reviewTemplateShare: authed.bots.reviewTemplateShare.handler(async ({ context, input }) => {
      await requireAdmin(deps, context.actor.userId);
      const reviewed = await reviewBotTemplateShare(deps.prisma, input);
      templatesChanged();
      return reviewed;
    }),
  };
}
