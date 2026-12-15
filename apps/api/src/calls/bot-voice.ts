import type { Actor } from "@rakazo/contracts";
import { withAbort } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError, safeIsSpaceOwner, visibleBotWhere } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { createVoiceCatalogCache } from "./voice-catalog-cache.js";

export async function loadBotVoiceId(prisma: PrismaClient, actor: Actor, botId: string) {
  if (botId.includes("\u0000")) throw new IsolationError();
  const visible = visibleBotWhere(actor.userId, await safeIsSpaceOwner(prisma, actor));
  const bot = await prisma.bot.findFirst({
    where: { id: botId, spaceId: actor.spaceId, AND: [visible] },
    select: { voiceId: true },
  });
  if (!bot) throw new IsolationError();
  return bot.voiceId;
}

const deploymentVoices = createVoiceCatalogCache();

// Bot overrides have no provider attached. Only send a saved ID the included connection offers.
export async function supportedBotVoice(
  id: string,
  connection: readonly string[],
  list: () => Promise<{ id: string }[]>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  // Cancel only this caller's wait. Other requests may share the catalog read.
  const voices = await withAbort(
    bestEffort("list included bot voices", deploymentVoices.get(connection, list)),
    signal,
  );
  return voices?.some((voice) => voice.id === id) ? id : null;
}
