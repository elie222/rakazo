import {
  browserEgressBotScope,
  browserEgressDeviceScope,
  browserEgressSetting,
} from "@rakazo/adapters";
import { ClientError } from "@rakazo/core";
import { Prisma } from "@rakazo/db";
import type { RouterContext } from "./context.js";

export function botDetailsRoutes({ authed, deps, repos }: RouterContext) {
  return {
    get: authed.bots.get.handler(async ({ context, input }) => {
      const found = await repos.getBotView(context.actor, input.botId);
      return { ...found, meetingsEnabled: await deps.meetings?.visible(context.actor, found.id) };
    }),
    browserEgress: authed.bots.browserEgress.handler(async ({ context, input }) => {
      const bot = await repos.getBot(context.actor, input.botId);
      if (bot.userId !== context.actor.userId) return { available: false, setting: null };
      const available =
        Boolean(deps.userDevices) &&
        URL.parse(deps.env.webOrigin)?.protocol === "https:" &&
        Boolean(
          await deps.prisma.bot.findFirst({
            where: { id: bot.id, ...browserEgressBotScope(bot.userId) },
            select: { id: true },
          }),
        );
      return { available, setting: browserEgressSetting(bot.browserEgress) };
    }),
    setBrowserEgress: authed.bots.setBrowserEgress.handler(async ({ context, input }) => {
      const { userId, spaceId } = context.actor;
      const bot = await repos.getBot(context.actor, input.botId);
      if (bot.userId !== userId)
        throw new ClientError("FORBIDDEN", "Only the bot owner can set browser routing.");
      if (input.setting) {
        if (!deps.userDevices || URL.parse(deps.env.webOrigin)?.protocol !== "https:")
          throw new ClientError(
            "BAD_REQUEST",
            "Browser routing requires paired devices and HTTPS.",
          );
        if (
          !(await deps.prisma.userDevice.findFirst({
            where: browserEgressDeviceScope(userId, input.setting.deviceId),
            select: { id: true },
          }))
        ) {
          throw new ClientError("BAD_REQUEST", "Pair this computer in the desktop app first.");
        }
      }
      const updated = await deps.prisma.bot.updateMany({
        where: {
          id: bot.id,
          spaceId,
          userId,
          ...(input.setting && browserEgressBotScope(userId)),
        },
        data: { browserEgress: input.setting ?? Prisma.DbNull },
      });
      if (!updated.count) {
        throw new ClientError(
          "BAD_REQUEST",
          "Browser routing needs a dedicated bot computer in a private Space.",
        );
      }
      await deps.events.publishSpaceChange?.(spaceId, "browserRouting");
      return input.setting;
    }),
  };
}
