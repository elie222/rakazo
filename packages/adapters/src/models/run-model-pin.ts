import { usableModelId } from "@rakazo/contracts";
import { BACKGROUND_HELPER_TRIGGER } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";

export type ModelChoice = {
  modelProvider: string | null;
  modelId: string | null;
  thinkingLevel: string | null;
  /** The bot's preferred connection for its model. */
  modelCredentialId?: string | null;
};

/**
 * The model a queued run will use. `modelPinned` is the choice captured when the
 * run was created. Model columns written later only record the attempt, so a
 * routine that follows its bot still follows the bot after a resume.
 */
export function runModelChoice(
  run: ModelChoice & { modelPinned?: boolean; trigger?: string | null },
  bot: ModelChoice,
): ModelChoice {
  if (run.modelPinned && run.modelProvider && usableModelId(run.modelId)) {
    return {
      modelProvider: run.modelProvider,
      modelId: run.modelId,
      thinkingLevel: run.thinkingLevel,
    };
  }
  return {
    modelProvider: bot.modelProvider,
    modelId: bot.modelId,
    thinkingLevel:
      (run.trigger === BACKGROUND_HELPER_TRIGGER ? run.thinkingLevel : null) ?? bot.thinkingLevel,
    ...(bot.modelCredentialId ? { modelCredentialId: bot.modelCredentialId } : {}),
  };
}

/** The model columns a routine's run starts with; empty when it follows the bot. */
export function routineRunModelPin(routine: ModelChoice): {
  modelProvider?: string;
  modelId?: string;
  thinkingLevel?: string | null;
  modelPinned?: true;
} {
  if (!routine.modelProvider || !routine.modelId) return {};
  return {
    modelProvider: routine.modelProvider,
    modelId: routine.modelId,
    thinkingLevel: routine.thinkingLevel,
    modelPinned: true,
  };
}

/** Only an explicit choice survives a background job, never an attempted model or login. */
export async function completionModelPin(
  tx: Prisma.TransactionClient,
  {
    spaceId,
    userId,
    botId,
    threadId,
  }: { spaceId: string; userId: string; botId: string; threadId: string },
  runId: string | null,
  scope: "thread" | "cloudReply" = "thread",
) {
  if (!runId) return {};
  const origin = await tx.run.findFirst({
    where: {
      id: runId,
      spaceId,
      userId,
      ...(scope === "thread" ? { botId, threadId } : {}),
      modelPinned: true,
    },
    select: { modelProvider: true, modelId: true, thinkingLevel: true },
  });
  return origin ? routineRunModelPin(origin) : {};
}
