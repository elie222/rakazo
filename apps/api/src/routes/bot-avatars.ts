import { avatarDesignerRefusal, imageGenerationAvailable } from "@rakazo/adapters";
import { AVATAR_DESIGNER_PREFIX } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { mayCreateBots } from "@rakazo/db";
import type { RouterContext } from "./context.js";

class DesignerConflictError extends ClientError {
  constructor() {
    super("CONFLICT", "This request belongs to another bot");
  }
}

class ImageGenerationUnavailableError extends ClientError {
  constructor(message: string) {
    super("BAD_REQUEST", message);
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
          input?.requestId && `${AVATAR_DESIGNER_PREFIX}${context.actor.userId}:${input.requestId}`;
        if (spawnKey) {
          const existing = await deps.prisma.bot.findUnique({
            where: {
              spaceId_spawnKey: { spaceId: context.actor.spaceId, spawnKey },
              archivedAt: null,
            },
            select: { id: true, userId: true },
          });
          if (existing && existing.userId !== context.actor.userId)
            throw new DesignerConflictError();
          if (existing) return repos.getBotView(context.actor, existing.id);
        }
        const refusal = await avatarDesignerRefusal(sources, context.actor);
        if (refusal) throw new ImageGenerationUnavailableError(refusal);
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
