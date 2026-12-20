import { deploymentModelChangesScope } from "@rakazo/db";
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
    createFromTemplate: authed.bots.createFromTemplate.handler(async ({ context, input }) => {
      const result = await createBotFromTemplate(
        agentImportServices,
        () => managedAppCatalog(deps.connectors, context.actor, "bots.createFromTemplate"),
        context.actor,
        input,
        context.signal,
      );
      if (result.created) {
        const templateId = /^[a-z0-9][a-z0-9-]{0,63}$/.test(input.templateId)
          ? input.templateId
          : undefined;
        deps.analytics?.capture(context.actor.userId, {
          name: "bot_created",
          origin: "template",
          ...(templateId ? { templateId } : {}),
        });
      }
      return result;
    }),
    templateSharing: authed.bots.templateSharing.handler(async ({ context, input }) =>
      botTemplateSharing(deps.prisma, context.actor, input.botId),
    ),
    shareTemplate: authed.bots.shareTemplate.handler(async ({ context, input }) => {
      const share = await shareBotTemplate(
        { prisma: deps.prisma, adminEmails: deps.env.adminEmails ?? [] },
        context.actor,
        input,
      );
      await deps.events.publishSpaceChange?.(deploymentModelChangesScope, "botTemplates");
      return share;
    }),
    unshareTemplate: authed.bots.unshareTemplate.handler(async ({ context, input }) => {
      const result = await unshareBotTemplate(deps.prisma, context.actor, input.botId);
      await deps.events.publishSpaceChange?.(deploymentModelChangesScope, "botTemplates");
      return result;
    }),
    templateShares: authed.bots.templateShares.handler(async ({ context, input }) => {
      await requireAdmin(deps, context.actor.userId);
      return listBotTemplateShares(deps.prisma, input.status);
    }),
    reviewTemplateShare: authed.bots.reviewTemplateShare.handler(async ({ context, input }) => {
      await requireAdmin(deps, context.actor.userId);
      const reviewed = await reviewBotTemplateShare(deps.prisma, input);
      await deps.events.publishSpaceChange?.(deploymentModelChangesScope, "botTemplates");
      return reviewed;
    }),
  };
}
