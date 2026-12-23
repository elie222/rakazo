import type { Actor, UpdateBotInput } from "@rakazo/contracts";
import { disabledBuiltinToolSet } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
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
 * Refuses a tool-list save made against a list that has changed since, and returns the stored list
 * as written to guard the write. It can hold retired names the bot read model shows as their
 * replacement.
 */
export async function guardDisabledBuiltinTools(
  prisma: PrismaClient,
  botId: string,
  expected: readonly string[] | undefined,
): Promise<string[] | undefined> {
  if (!expected) return undefined;
  const bot = await prisma.bot.findUnique({
    where: { id: botId },
    select: { disabledBuiltinTools: true },
  });
  const stored = bot?.disabledBuiltinTools ?? [];
  const current = disabledBuiltinToolSet(stored);
  const wanted = disabledBuiltinToolSet(expected);
  if (wanted.size !== current.size || [...wanted].some((tool) => !current.has(tool)))
    throw new ClientError("CONFLICT", "Tool settings changed. Try again.");
  return stored;
}
