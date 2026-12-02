import { botAvatarGenerationAvailable, generateBotAvatar } from "@rakazo/adapters";
import { deadlineSignal } from "@rakazo/core";
import type { RouterContext } from "./context.js";

const GENERATE_TIMEOUT_MS = 180_000;

export function botAvatarRoutes(ctx: RouterContext) {
  const { deps, repos, authed } = ctx;
  const generation = {
    prisma: deps.prisma,
    secretStore: deps.secrets,
    mediaGeneration: deps.mediaGeneration,
  };
  return {
    botAvatars: {
      generation: authed.botAvatars.generation.handler(async ({ context }) => ({
        available: await botAvatarGenerationAvailable(generation, context.actor),
      })),
      generate: authed.botAvatars.generate.handler(async ({ context, input, signal }) => {
        const bot = await repos.getBotView(context.actor, input.botId);
        const image = await generateBotAvatar(
          generation,
          context.actor,
          bot,
          input.look,
          deadlineSignal(GENERATE_TIMEOUT_MS, signal),
        );
        return { image };
      }),
    },
  };
}
