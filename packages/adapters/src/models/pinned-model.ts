import { OPENAI_COMPATIBLE_PROVIDER_ID, usableModelId } from "@rakazo/contracts";
import { connectablePersonalCli } from "../cli-models/personal-cli-connections.js";
import { runsOnClaudeCodeDeployment } from "../providers/cli-model/claude-code/deployment-models.js";
import { liveCatalogEntry } from "../runtime/pi/models/pi-live-catalog.js";
import type { ModelChoice } from "./model-selection.js";
import {
  isCatalogModelChoice,
  PINNED_PROVIDER_NOT_CONNECTED,
  UNKNOWN_PROVIDER_MODEL,
} from "./model-selection.js";

/** Why a pinned model cannot run on the credential that was found for it. */
export function pinnedModelCredentialError(
  choice: ModelChoice,
  credential: { defaultModel: string | null } | null,
): string | undefined {
  const modelId = usableModelId(choice.modelId);
  if (!choice.modelProvider || !modelId) return undefined;
  if (!credential)
    // The server's own Claude Code sign-in runs these with no connection.
    return runsOnClaudeCodeDeployment(choice.modelProvider, modelId)
      ? undefined
      : PINNED_PROVIDER_NOT_CONNECTED;
  // The enabled list lives in the secret, so the run path checks openai-compatible and CLI ids.
  if (
    choice.modelProvider === OPENAI_COMPATIBLE_PROVIDER_ID ||
    connectablePersonalCli(choice.modelProvider)
  ) {
    return undefined;
  }
  if (
    !isCatalogModelChoice(choice.modelProvider, modelId) &&
    !liveCatalogEntry(choice.modelProvider, modelId) &&
    credential.defaultModel !== modelId
  ) {
    return UNKNOWN_PROVIDER_MODEL;
  }
  return undefined;
}
