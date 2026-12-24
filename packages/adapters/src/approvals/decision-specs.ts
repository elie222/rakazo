import { openCodeDecisionModels } from "../providers/decision/opencode/decision-model.js";
import {
  openRouterDecisionModel,
  openRouterMicrosoftDecisionModel,
} from "../providers/decision/openrouter/decision-model.js";
import { typesafeDecisionModel } from "../providers/decision/typesafe/decision-model.js";
import type { DecisionModelSpec } from "./model-descriptor.js";

export const DECISION_MODEL_SPECS: readonly DecisionModelSpec[] = [
  openRouterDecisionModel,
  openRouterMicrosoftDecisionModel,
  typesafeDecisionModel,
  ...openCodeDecisionModels,
];

export function decisionModelSpec(provider: string, id: string) {
  return DECISION_MODEL_SPECS.find(
    (model) => model.provider === provider && (model.id === id || model.aliases?.includes(id)),
  );
}

export function decisionInputCost(
  pricing: Pick<DecisionModelSpec, "inputUsdPerMillion">,
  tokens: number,
) {
  return (tokens * pricing.inputUsdPerMillion) / 1_000_000;
}
