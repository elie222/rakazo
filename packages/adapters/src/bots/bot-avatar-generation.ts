import { randomUUID } from "node:crypto";
import type { MediaGenerationProvider, SecretStore } from "@rakazo/adapter-kit";
import { MediaGenerationError } from "@rakazo/adapter-kit";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { chargeMedia } from "@rakazo/db";
import { validateGeneratedMedia } from "../media/media-generation-provider.js";
import type { MediaSourceDeps } from "../media/media-sources.js";
import { resolveRunMediaSources } from "../media/media-sources.js";
import { hostedMediaPrice, hostedMediaWithinAllowance } from "../media/media-usage.js";
import { encodeBotAvatarImage } from "./bot-avatar.js";
import { botAvatarImagePrompt } from "./bot-avatar-generation.prompt.js";

export interface BotAvatarGenerationDeps {
  prisma: PrismaClient;
  secretStore: Pick<SecretStore, "load">;
  mediaGeneration?: MediaGenerationProvider;
}

export class BotAvatarGenerationError extends ClientError {}

async function imageSource(
  deps: BotAvatarGenerationDeps,
  scope: { userId: string; spaceId: string },
) {
  const mediaGeneration = await hostedMediaWithinAllowance(deps.prisma, deps.mediaGeneration);
  const sources: MediaSourceDeps = { ...deps, mediaGeneration };
  return (await resolveRunMediaSources(sources, scope)).image;
}

/** Whether this member can generate images, from their own connection or the deployment's. */
export async function botAvatarGenerationAvailable(
  deps: BotAvatarGenerationDeps,
  scope: { userId: string; spaceId: string },
) {
  return Boolean(await (await imageSource(deps, scope))?.());
}

const unavailable = () =>
  new BotAvatarGenerationError(
    "BAD_REQUEST",
    "Image generation isn't set up.",
    "media_unavailable",
  );
const failed = () =>
  new BotAvatarGenerationError(
    "SERVICE_UNAVAILABLE",
    "The image model couldn't make that picture. Try a different description.",
  );

const PROVIDER_REFUSALS: Record<MediaGenerationError["code"], () => ClientError> = {
  unsupported: unavailable,
  invalid_input: () =>
    new BotAvatarGenerationError(
      "BAD_REQUEST",
      "The image model couldn't make that picture. Try a different description.",
    ),
  output_limit: failed,
  provider_failure: failed,
  rate_limit: () =>
    new BotAvatarGenerationError("TOO_MANY_REQUESTS", "The image model is busy. Try again soon."),
  authentication: () =>
    new BotAvatarGenerationError(
      "BAD_REQUEST",
      "The image model refused its key. Check the connection in Models.",
      "media_authentication",
    ),
};

/**
 * Generates a picture of the bot from a description and returns it as an avatar value. Made
 * with the member's own image model when they chose one, else the deployment's, which charges
 * the organization's media balance once it succeeds.
 */
export async function generateBotAvatar(
  deps: BotAvatarGenerationDeps,
  scope: { userId: string; spaceId: string },
  bot: { id: string; name: string; description: string },
  look: string,
  signal: AbortSignal,
): Promise<string> {
  const source = await (await imageSource(deps, scope))?.();
  if (!source) throw unavailable();
  const priced = await hostedMediaPrice(deps.prisma, source, scope.spaceId)?.("image");
  if (priced && "error" in priced)
    throw new BotAvatarGenerationError("FORBIDDEN", priced.error, "media_refused");
  const operationId = randomUUID();
  let output: Awaited<ReturnType<MediaGenerationProvider["generateImage"]>>;
  try {
    output = await source.provider.generateImage(
      { prompt: botAvatarImagePrompt(bot, look) },
      { ...scope, botId: bot.id, operationId, traceId: operationId, signal },
    );
    validateGeneratedMedia(output, "image");
  } catch (error) {
    if (error instanceof MediaGenerationError) throw PROVIDER_REFUSALS[error.code]();
    throw error;
  }
  const image = await encodeBotAvatarImage(output.bytes);
  const charge = priced?.charge;
  if (charge)
    await deps.prisma.$transaction((tx) =>
      chargeMedia(tx, {
        organizationId: charge.organizationId,
        source: `avatar:${operationId}`,
        kind: "image",
        amountMicros: output.costMicros ?? charge.micros,
      }),
    );
  return image;
}
