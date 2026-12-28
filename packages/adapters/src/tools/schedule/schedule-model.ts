import {
  ConnectionSetupError,
  canonicalPiProviderId,
  ThinkingLevelSchema,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { assertCanChangeBot, IsolationError } from "@rakazo/db";
import {
  deploymentCliModels,
  personalCliAccessCheck,
} from "../../cli-models/personal-cli-connections.js";
import { resolveModelChoice } from "../../models/model-choice.js";
import {
  modelProviderAllowed,
  modelProviderAllowlist,
} from "../../models/model-provider-allowlist.js";
import type { ModelChoice } from "../../models/model-selection.js";
import { assertRoutineModelChoice, routineModelPatch } from "../../routines/routine-model.js";
import { isScheduleValueProvided } from "../schedule-timing.js";
import type { ScheduleToolDeps } from "../schedule-tools.js";

export type ScheduleModelFields = { model?: unknown; thinkingLevel?: unknown };

export function scheduleModelFields(args: Record<string, unknown>): ScheduleModelFields {
  return {
    ...(isScheduleValueProvided(args.model) ? { model: args.model } : {}),
    ...(isScheduleValueProvided(args.thinkingLevel) ? { thinkingLevel: args.thinkingLevel } : {}),
  };
}

export function scheduleModelView(row: ModelChoice) {
  return row.modelProvider && row.modelId
    ? {
        model: { provider: canonicalPiProviderId(row.modelProvider), id: row.modelId },
        thinkingLevel: row.thinkingLevel ?? null,
      }
    : {};
}

export type ScheduleModelDeps = Pick<
  ScheduleToolDeps,
  | "prisma"
  | "secretStore"
  | "billingEnabled"
  | "deploymentModelConfigured"
  | "codexCatalog"
  | "mcpAllowPrivateEndpoint"
>;

export async function scheduleBotError(
  prisma: ScheduleToolDeps["prisma"],
  input: { spaceId: string; userId: string; botId: string },
) {
  const bot = await prisma.bot.findFirst({
    where: { id: input.botId, spaceId: input.spaceId, archivedAt: null },
    select: { id: true, userId: true, conversationMode: true, access: true, spaceRole: true },
  });
  if (!bot) return { error: "Bot not found." };
  try {
    await assertCanChangeBot(prisma, input, bot, { ignorePrivateMode: true });
  } catch (error) {
    if (error instanceof ClientError || error instanceof IsolationError)
      return { error: error.message };
    throw error;
  }
}

export async function scheduleModelPatch(
  deps: ScheduleModelDeps,
  input: ScheduleModelFields & { spaceId: string; userId: string },
  existing?: ModelChoice,
): Promise<{ patch?: ModelChoice } | { error: string }> {
  const { model, thinkingLevel } = input;
  if (model === undefined && thinkingLevel === undefined) return {};
  if (model !== undefined && (typeof model !== "string" || !model.trim()))
    return { error: "Enter a model name or id." };
  const requested =
    thinkingLevel === "default" ? null : ThinkingLevelSchema.safeParse(thinkingLevel).data;
  if (thinkingLevel !== undefined && requested === undefined)
    return { error: "Invalid thinking level." };
  const fields: Partial<ModelChoice> = { thinkingLevel: requested };
  if (model === "default") {
    fields.modelProvider = null;
    fields.modelId = null;
  } else if (model) {
    if (!deps.secretStore) return { error: "Model connections are unavailable." };
    const cli = deps.deploymentModelConfigured && !deps.billingEnabled ? deploymentCliModels() : [];
    const chosen = await resolveModelChoice({ ...deps, secretStore: deps.secretStore }, input, {
      model,
      preferredProvider: existing?.modelProvider,
      deploymentModels:
        cli.length &&
        modelProviderAllowed(modelProviderAllowlist(), cli[0]!.provider) &&
        !(await personalCliAccessCheck(deps)())
          ? cli
          : undefined,
    });
    if (!chosen.ok) return { error: chosen.error };
    fields.modelProvider = chosen.provider;
    fields.modelId = chosen.model;
  }
  try {
    const { patch, validate } = routineModelPatch(fields, existing);
    if (validate || (model && patch.modelId)) {
      if (!deps.secretStore) return { error: "Model connections are unavailable." };
      await assertRoutineModelChoice(
        {
          ...deps,
          secretStore: deps.secretStore,
          deployment: deps.deploymentModelConfigured ? undefined : null,
        },
        input,
        patch,
      );
    }
    return { patch };
  } catch (error) {
    if (error instanceof ClientError || error instanceof ConnectionSetupError)
      return { error: error.message };
    throw error;
  }
}
