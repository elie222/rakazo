import type { Actor, UpdateBotInput } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { assertCanChangeBot, conversationModeOf } from "@rakazo/db";

/**
 * Refuses a shared edit on a bot the caller only uses. A save that names only the caller's own
 * mute is always theirs to make, including on a private bot. Returns whether the mode changed.
 */
export async function botUpdateAccess(
  prisma: PrismaClient,
  actor: Actor,
  existing: Parameters<typeof assertCanChangeBot>[2],
  input: UpdateBotInput,
): Promise<boolean> {
  const modeChange =
    input.conversationMode !== undefined && input.conversationMode !== conversationModeOf(existing);
  const muteOnly =
    input.notifyOnFinish !== undefined &&
    Object.entries(input).every(
      ([key, value]) => value === undefined || key === "botId" || key === "notifyOnFinish",
    );
  if (!muteOnly) await assertCanChangeBot(prisma, actor, existing, { modeChange });
  return modeChange;
}

/**
 * The stored list as written guards a tool-list write. It can hold retired names that the bot
 * read model shows as their replacement.
 */
export async function storedDisabledBuiltinTools(prisma: PrismaClient, botId: string) {
  const bot = await prisma.bot.findUnique({
    where: { id: botId },
    select: { disabledBuiltinTools: true },
  });
  return bot?.disabledBuiltinTools ?? [];
}
