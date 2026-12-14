import { imageGenerationAvailable } from "@autobots/adapters";
import type { RouterContext } from "./context.js";

/** The bot a matching set of pictures is made in, named for what it does. */
const AVATAR_DESIGNER_NAME = "Avatar designer";

/** Picture requests are chat messages the person sends, so the bot's own image tools price and charge them. */
export function botAvatarRoutes(ctx: RouterContext) {
  const { deps, authed, repos } = ctx;
  const sources = {
    prisma: deps.prisma,
    secretStore: deps.secrets,
    mediaGeneration: deps.mediaGeneration,
  };
  return {
    botAvatars: {
      generation: authed.botAvatars.generation.handler(async ({ context }) => ({
        available: await imageGenerationAvailable(sources, context.actor),
      })),
      // No intro run: the person's own first message, already in its composer, starts it.
      createDesigner: authed.botAvatars.createDesigner.handler(({ context }) =>
        repos.createBot(context.actor, {
          name: AVATAR_DESIGNER_NAME,
          description: "",
          instructions: "",
          notifyOnFinish: true,
        }),
      ),
    },
  };
}
