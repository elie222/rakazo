import { imageGenerationAvailable } from "@rakazo/adapters";
import { ClientError } from "@rakazo/core";
import { mayCreateBots } from "@rakazo/db";
import type { RouterContext } from "./context.js";

class ImageGenerationUnavailableError extends ClientError {
  constructor() {
    super("BAD_REQUEST", "Image generation is unavailable in this Space");
  }
}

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
      generation: authed.botAvatars.generation.handler(async ({ context }) => {
        const available = await imageGenerationAvailable(sources, context.actor);
        return {
          available,
          canCreateDesigner: available && (await mayCreateBots(deps.prisma, context.actor)),
        };
      }),
      // No intro run: the person's own first message, already in its composer, starts it.
      createDesigner: authed.botAvatars.createDesigner.handler(async ({ context, input }) => {
        const spawnKey =
          input?.requestId && `avatar-designer:${context.actor.userId}:${input.requestId}`;
        if (spawnKey) {
          const existing = await deps.prisma.bot.findUnique({
            where: {
              spaceId_spawnKey: { spaceId: context.actor.spaceId, spawnKey },
              userId: context.actor.userId,
              archivedAt: null,
            },
            select: { id: true },
          });
          if (existing) return repos.getBotView(context.actor, existing.id);
        }
        if (!(await imageGenerationAvailable(sources, context.actor))) {
          throw new ImageGenerationUnavailableError();
        }
        return repos.createBot(context.actor, {
          spawnKey,
          name: AVATAR_DESIGNER_NAME,
          description: "",
          instructions: "",
          notifyOnFinish: true,
        });
      }),
    },
  };
}
