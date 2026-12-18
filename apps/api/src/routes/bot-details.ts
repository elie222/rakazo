import { randomUUID } from "node:crypto";
import { browserEgressBotScope, browserEgressDeviceScope } from "@rakazo/adapters";
import { BrowserEgressSettings } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { runAsSystem } from "@rakazo/db";
import type { RouterContext } from "./context.js";

export function botDetailsRoutes({ authed, deps, repos }: RouterContext) {
  return {
    get: authed.bots.get.handler(async ({ context, input }) => {
      const found = await repos.getBotView(context.actor, input.botId);
      return {
        ...found,
        meetingVoiceAvailable: deps.meetings?.voiceAvailable(context.actor.spaceId),
        meetingsEnabled: await deps.meetings?.visible(context.actor, found.id),
      };
    }),
    browserEgress: authed.bots.browserEgress.handler(async ({ context, input }) => {
      const bot = await repos.getBot(context.actor, input.botId);
      if (bot.userId !== context.actor.userId) return { available: false, setting: null };
      const available =
        deps.browserEgressEnabled === true &&
        Boolean(
          await deps.prisma.bot.findFirst({
            where: { id: bot.id, ...browserEgressBotScope(bot.userId) },
            select: { id: true },
          }),
        );
      const setting = BrowserEgressSettings.safeParse(bot.browserEgress).data;
      if (!setting) return { available, setting: null };
      const paired = await runAsSystem("check the bot owner's browser routing pairing", () =>
        deps.prisma.userDevice.findFirst({
          where: browserEgressDeviceScope(setting.deviceId, bot.userId),
          select: { id: true },
        }),
      );
      return { available, setting: paired ? setting : null };
    }),
    clearBrowserEgress: authed.bots.clearBrowserEgress.handler(async ({ context, input }) => {
      const { userId, spaceId } = context.actor;
      const bot = await repos.getBot(context.actor, input.botId);
      if (bot.userId !== userId)
        throw new ClientError("FORBIDDEN", "Only the bot owner can set browser routing.");
      const updated = await deps.prisma.bot.updateMany({
        where: { id: bot.id, spaceId, userId },
        // Move the consent revision even if no route has been saved yet.
        data: { browserEgress: { revision: randomUUID() } },
      });
      if (!updated.count) throw new ClientError("NOT_FOUND", "Bot not found.");
      await deps.events.publishSpaceChange?.(spaceId, "browserRouting");
      return null;
    }),
  };
}
