import { managedAppCatalog } from "../account/onboarding.js";
import { requireAdmin } from "../auth/admins.js";
import {
  botTemplateSharing,
  listBotTemplateShares,
  reviewBotTemplateShare,
  shareBotTemplate,
  unshareBotTemplate,
} from "../bots/bot-template-shares.js";
import { createBotFromTemplate, listBotTemplates } from "../bots/bot-templates.js";
import type { RouterContext } from "./context.js";

/** Bot templates: the built-in ones, and bots people on this server share once an admin approves. */
export function botTemplateRoutes(ctx: RouterContext) {
  const { deps, agentImportServices, authed } = ctx;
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
    shareTemplate: authed.bots.shareTemplate.handler(async ({ context, input }) =>
      shareBotTemplate(
        { prisma: deps.prisma, adminEmails: deps.env.adminEmails ?? [] },
        context.actor,
        input,
      ),
    ),
    unshareTemplate: authed.bots.unshareTemplate.handler(async ({ context, input }) =>
      unshareBotTemplate(deps.prisma, context.actor, input.botId),
    ),
    templateShares: authed.bots.templateShares.handler(async ({ context, input }) => {
      await requireAdmin(deps, context.actor.userId);
      return listBotTemplateShares(deps.prisma, input.status);
    }),
    reviewTemplateShare: authed.bots.reviewTemplateShare.handler(async ({ context, input }) => {
      await requireAdmin(deps, context.actor.userId);
      return reviewBotTemplateShare(deps.prisma, input);
    }),
  };
}
