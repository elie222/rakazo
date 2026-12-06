import { ORPCError } from "@orpc/server";
import type { BotModelChangeDeps } from "@rakazo/adapters";
import { validateBotModelChange } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { botModelCredentialAfter, readSpacePolicy } from "@rakazo/db";

type BotModel = {
  modelProvider: string | null;
  modelId: string | null;
  modelCredentialId?: string | null;
};

/** The model a bot update leaves the bot on; refuses one, or a thinking level, the member cannot run. */
export async function checkedBotModelUpdate(
  prisma: Pick<PrismaClient, "spacePolicy">,
  deps: BotModelChangeDeps,
  actor: Pick<Actor, "userId" | "spaceId">,
  existing: BotModel,
  input: Partial<BotModel> & { thinkingLevel?: string | null },
): Promise<{ provider: string | null; model: string | null }> {
  const provider = input.modelProvider !== undefined ? input.modelProvider : existing.modelProvider;
  const model = input.modelId !== undefined ? input.modelId : existing.modelId;
  const modelCredentialId = botModelCredentialAfter(
    { ...existing, modelCredentialId: existing.modelCredentialId ?? null },
    { modelProvider: provider, modelId: model, modelCredentialId: input.modelCredentialId },
  );
  // Under a lock a thinking level is checked against the model the Space runs.
  const locked = (await readSpacePolicy(prisma, actor.spaceId)).model;
  const modelChange = await validateBotModelChange(deps, {
    userId: actor.userId,
    spaceId: actor.spaceId,
    provider: locked?.provider ?? provider,
    model: locked?.modelId ?? model,
    thinkingLevel: input.thinkingLevel,
    credentialId: locked ? null : modelCredentialId,
    // The Space already runs its locked model, so only a level is checked, never the model.
    current: locked
      ? { provider: locked.provider, model: locked.modelId, credentialId: null }
      : {
          provider: existing.modelProvider,
          model: existing.modelId,
          credentialId: existing.modelCredentialId,
        },
  });
  if (!modelChange.ok) throw new ORPCError("BAD_REQUEST", { message: modelChange.error });
  return { provider, model };
}
