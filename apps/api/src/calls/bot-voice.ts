import type { AdapterContext, VoiceProvider, VoiceSynthesizeRequest } from "@rakazo/adapter-kit";
import { VoiceProviderRefusedError } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { ClientError, withAbort } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError, safeIsSpaceOwner, visibleBotWhere } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { DeploymentVoice } from "../voice/deployment-config.js";
import { createVoiceCatalogCache } from "./voice-catalog-cache.js";

export async function loadBotVoiceId(prisma: PrismaClient, actor: Actor, botId: string) {
  if (botId.includes("\u0000")) throw new IsolationError();
  const visible = visibleBotWhere(actor.userId, await safeIsSpaceOwner(prisma, actor));
  const bot = await prisma.bot.findFirst({
    where: { id: botId, spaceId: actor.spaceId, AND: [visible] },
    select: { voiceId: true, externalChatId: true },
  });
  if (!bot) throw new IsolationError();
  if (bot.externalChatId) {
    throw new ClientError("BAD_REQUEST", "Private assistant messages cannot be read aloud.");
  }
  return bot.voiceId;
}

// A new deployment configuration gets a fresh catalog without using credentials as cache keys.
const catalogs = new WeakMap<DeploymentVoice, ReturnType<typeof createVoiceCatalogCache>>();

// Bot overrides have no provider attached. Only send a saved ID the included connection offers.
export async function includedBotVoice(
  id: string | undefined,
  deployment: DeploymentVoice,
  provider: VoiceProvider,
  apiKey: string,
  context: AdapterContext,
  mode: "speech" | "realtime",
) {
  context.signal.throwIfAborted();
  if (!id || id === deployment.voiceId) return deployment.voiceId;
  let catalog = catalogs.get(deployment);
  if (!catalog) {
    catalog = createVoiceCatalogCache();
    catalogs.set(deployment, catalog);
  }
  const model = deployment.pricing.synthesize.model;
  // Cancel only this caller's wait. Other requests may share the catalog read.
  const voices = await withAbort(
    catalog.get([mode, model], async () => {
      try {
        return await provider.listVoices(
          apiKey,
          { ...context, signal: AbortSignal.timeout(2_000) },
          { model, confirmedOnly: true, realtime: mode === "realtime" },
        );
      } catch {
        // Cache the fallback for the catalog TTL without logging provider response bodies.
        getLogger().warn("Could not list included bot voices", {
          provider: deployment.provider,
          mode,
        });
        return [];
      }
    }),
    context.signal,
  );
  return voices.some((voice) => voice.id === id) ? id : deployment.voiceId;
}

// A saved bot voice names no provider, so a new default provider can refuse it. Speak once more
// with the connection's default voice, and report that voice as the one used.
export async function synthesizeWithFallback(
  provider: VoiceProvider,
  request: VoiceSynthesizeRequest,
  context: AdapterContext,
  fallbackVoiceId: string | undefined,
) {
  try {
    return await provider.synthesize(request, context);
  } catch (error) {
    const refused =
      error instanceof VoiceProviderRefusedError && [400, 404, 422].includes(error.status);
    if (!refused || !fallbackVoiceId || fallbackVoiceId === request.voiceId) throw error;
    context.signal.throwIfAborted();
    const clip = await provider.synthesize({ ...request, voiceId: fallbackVoiceId }, context);
    return { ...clip, voiceId: clip.voiceId ?? fallbackVoiceId };
  }
}
