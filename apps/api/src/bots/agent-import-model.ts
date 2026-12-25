import type { ImportedRoutine } from "@rakazo/adapters";
import { isCatalogModelChoice } from "@rakazo/adapters";
import type { AgentImportPlan } from "@rakazo/contracts";
import { CreateRoutineInput } from "@rakazo/contracts";

type PlanModel = AgentImportPlan["model"];
type RoutinePlanModel = AgentImportPlan["routines"][number]["model"];
type RoutineInput = ReturnType<typeof CreateRoutineInput.parse>;

/**
 * A plan model is usable now, or once a key for its provider is selected and it is a valid
 * catalog model. The bot's model and each routine model share this one rule.
 */
export function planModelUsable(
  model: PlanModel | RoutinePlanModel | null | undefined,
  keyedProviders: ReadonlySet<string>,
): boolean {
  if (!model) return false;
  return (
    model.status === "ready" ||
    (model.status === "needs_key" &&
      keyedProviders.has(model.provider) &&
      isCatalogModelChoice(model.provider, model.modelId))
  );
}

export type RoutineModelPreview = {
  modelFields: { modelProvider?: string; modelId?: string };
  model?: RoutinePlanModel;
  /** The model could not be used and its provider key is not offered in this import. */
  addDroppedWarning: boolean;
};

/**
 * Classifies one routine's source model for the preview. A known model whose provider key is
 * imported in the same step stays `needs_key` without a dropped warning; the checkbox state is
 * resolved when the bot is created.
 */
export async function previewRoutineModel(
  validate: (provider: string, modelId: string) => Promise<string | null>,
  routine: ImportedRoutine,
  keyOffered: boolean,
): Promise<RoutineModelPreview> {
  if (!routine.model) return { modelFields: {}, addDroppedWarning: false };
  const { provider, modelId, title, known } = routine.model;
  const usable = (await validate(provider, modelId)) === null;
  if (usable) {
    return { modelFields: { modelProvider: provider, modelId }, addDroppedWarning: false };
  }
  return {
    modelFields: {},
    model: { id: "model", title, provider, modelId, status: known ? "needs_key" : "unknown" },
    addDroppedWarning: !known || !keyOffered,
  };
}

/**
 * Builds the routine input with the model pin once the selected keys are known. A plan model
 * that is not usable with those keys leaves the routine on the bot's default model.
 */
export function routineInputWithModel(
  input: RoutineInput,
  model: RoutinePlanModel,
  keyedProviders: ReadonlySet<string>,
): RoutineInput {
  if (model && planModelUsable(model, keyedProviders)) {
    return CreateRoutineInput.parse({
      ...input,
      modelProvider: model.provider,
      modelId: model.modelId,
    });
  }
  return input;
}
