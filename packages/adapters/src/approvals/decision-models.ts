import type { ModelCatalogEntry } from "@rakazo/contracts";
import { DECISION_MODEL_SPECS, decisionInputCost } from "./decision-specs.js";
import { HttpDecisionProvider } from "./http-decisions.js";
import type { DecisionCalibration, DecisionModelDescriptor } from "./model-descriptor.js";

export { decisionInputCost };

const models: readonly DecisionModelDescriptor[] = DECISION_MODEL_SPECS.map((spec) => ({
  ...spec,
  create: (options) => new HttpDecisionProvider(spec.provider, options),
}));

export function decisionModel(provider: string, id: string) {
  return models.find(
    (model) => model.provider === provider && (model.id === id || model.aliases?.includes(id)),
  );
}
export function decisionModelCatalog(): ModelCatalogEntry[] {
  return models.flatMap((model) =>
    model.catalog
      ? [
          {
            ...model.catalog,
            ...(model.dataRetentionControl ? { dataRetentionControl: true as const } : {}),
          },
        ]
      : [],
  );
}

/** Only a single explicitly designated, configured default can supply included checks. */
export function includedDecisionModel(env: NodeJS.ProcessEnv = process.env) {
  const defaults = models.filter((model) => model.includedByDefault && model.deploymentApiKey(env));
  return defaults.length === 1 ? defaults[0] : undefined;
}

/** Each scale's confidence for a chosen answer of probability p; a new scale must add its own. */
const confidenceAt: Record<DecisionCalibration["confidenceScale"], (p: number) => number> = {
  linear: (p) => 2 * p - 1,
};

/** The model's own confidence that matches its pass probability floor, so the gate compares like with like. */
export function passConfidenceFloor(calibration: DecisionCalibration): number {
  const floor = confidenceAt[calibration.confidenceScale](calibration.minPassProbability);
  // Rounded so a model reporting exactly the floor (0.32 for p 0.66) is not lost to float error.
  return Math.round(floor * 1e9) / 1e9;
}
