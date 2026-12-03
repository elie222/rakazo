import { imageGenerationAvailable } from "@rakazo/adapters";
import { bestEffort } from "@rakazo/logging";
import {
  AVATAR_DESIGNER_NAME,
  AVATAR_OPTIONS_REQUEST,
  AVATAR_SET_REQUEST,
} from "../bots/bot-avatar-requests.prompt.js";
import { sendAsUser } from "../threads/thread-send.js";
import type { RouterContext } from "./context.js";

/** Picture requests are chat messages, so the bot's own image tools price and charge them. */
export function botAvatarRoutes(ctx: RouterContext) {
  const { deps, authed, repos, codexCatalog, removeBot } = ctx;
  const sources = {
    prisma: deps.prisma,
    secretStore: deps.secrets,
    mediaGeneration: deps.mediaGeneration,
  };
  const ask = (actor: Parameters<typeof sendAsUser>[1], botId: string, text: string) =>
    sendAsUser({ ...deps, codexCatalog }, actor, { botId, text });
  return {
    botAvatars: {
      generation: authed.botAvatars.generation.handler(async ({ context }) => ({
        available: await imageGenerationAvailable(sources, context.actor),
      })),
      requestSet: authed.botAvatars.requestSet.handler(async ({ context }) => {
        const bot = await repos.createBot(context.actor, {
          name: AVATAR_DESIGNER_NAME,
          description: "",
          instructions: "",
          notifyOnFinish: true,
        });
        try {
          await ask(context.actor, bot.id, AVATAR_SET_REQUEST);
        } catch (error) {
          await bestEffort(
            "remove an avatar designer that could not start",
            removeBot(context.actor, bot.id, { deleteMemories: true }),
          );
          throw error;
        }
        return bot;
      }),
      requestOptions: authed.botAvatars.requestOptions.handler(async ({ context, input }) => {
        await ask(context.actor, input.botId, AVATAR_OPTIONS_REQUEST);
        return { ok: true as const };
      }),
    },
  };
}
