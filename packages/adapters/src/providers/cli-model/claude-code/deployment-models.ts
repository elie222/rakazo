import type { Models } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type { ModelCatalogEntry, ThinkingLevel } from "@rakazo/contracts";
import { resolveDeploymentModel } from "../../../models/deployment-model.js";
import { catalogModelLabel, hiddenCatalogModel } from "../../../runtime/pi/models/pi-models.js";
import { CLAUDE_CODE_PROVIDER_ID, claudeCodeModel, claudeCodeModelIds } from "./provider.js";

let cachedCatalog: Models | undefined;
const catalog = () => (cachedCatalog ??= builtinModels());

/**
 * The models a server that runs on its own Claude Code sign-in offers every bot without a
 * connection: its deployment model, then the Claude models of Anthropic's catalog agents can run.
 */
function claudeCodeDeploymentModelIds(): string[] {
  const deployment = resolveDeploymentModel();
  if (
    !deployment.configured ||
    !deployment.hostCredentials ||
    deployment.provider !== CLAUDE_CODE_PROVIDER_ID
  )
    return [];
  return claudeCodeModelIds(deployment.model, catalog()).filter(
    (id) => id === deployment.model || !hiddenCatalogModel({ provider: "anthropic", id }),
  );
}

/** Whether the server's own Claude Code sign-in runs this model, with no member's connection. */
export function runsOnClaudeCodeDeployment(provider: string, modelId: string): boolean {
  return provider === CLAUDE_CODE_PROVIDER_ID && claudeCodeDeploymentModelIds().includes(modelId);
}

export function claudeCodeDeploymentCatalog(): ModelCatalogEntry[] {
  const anthropicIds = catalog()
    .getModels("anthropic")
    .map((card) => card.id);
  return claudeCodeDeploymentModelIds().map((id) => {
    const model = claudeCodeModel(id, catalog());
    return {
      provider: CLAUDE_CODE_PROVIDER_ID,
      providerName: "Claude Code",
      id,
      label: catalogModelLabel(id, model.name, anthropicIds),
      billing: "Uses this server's Claude Code sign-in and Claude plan. Rakazo does not pay.",
      managed: true,
      reasoning: Boolean(model.reasoning),
      thinkingLevels: getSupportedThinkingLevels(model) as ThinkingLevel[],
      images: model.input.includes("image"),
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
    };
  });
}
