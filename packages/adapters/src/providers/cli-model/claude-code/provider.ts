import type {
  Api,
  Model,
  Models,
  MutableModels,
  Provider,
  SimpleStreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { createProvider, lazyStream } from "@earendil-works/pi-ai";
import type { ModelCatalogEntry } from "@rakazo/contracts";
import { ConnectionSetupError } from "@rakazo/contracts";
import { errorMessage } from "@rakazo/core";
import type { PersonalCliAccessCheck } from "../../../cli-models/personal-access.js";
import type { ProbedCliModels } from "../../../runtime/acp/acp-probe.js";
import { catalogModelServesAgents, listPiCatalog } from "../../../runtime/pi/models/pi-models.js";
import { createRuntimeModels } from "../../../runtime/pi/pi-runtime-models.js";
import { checkClaudeCode } from "./cli.js";
import { CLAUDE_CODE_PROVIDER_ID, CLAUDE_CODE_SIGN_IN_COMMAND } from "./provider-id.js";
import { workingFolder } from "./sessions.js";

export { CLAUDE_CODE_PROVIDER_ID, CLAUDE_CODE_SIGN_IN_COMMAND };

const CLAUDE_CODE_API = "claude-code-cli";
const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_MAX_TOKENS = 32_000;
const CLAUDE_CODE_DISPLAY_NAME = "Claude Code (CLI)";
const CLAUDE_CODE_HINT = "Claude Code (local CLI)";
const CLAUDE_CODE_BILLING =
  "Uses your local Claude Code CLI sign-in and Claude plan. Rakazo does not pay.";

interface ClaudeCodeProviderOptions {
  modelId?: string;
  accessCheck?: PersonalCliAccessCheck;
}

/** The CLI takes Anthropic's model ids, so Pi's card for the same id supplies the limits. */
export function claudeCodeModel(id: string, models: Models): Model<Api> {
  const card = models.getModel("anthropic", id);
  return {
    id,
    name: card?.name ?? id,
    api: CLAUDE_CODE_API,
    provider: CLAUDE_CODE_PROVIDER_ID,
    baseUrl: "",
    reasoning: card?.reasoning ?? true,
    ...(card?.thinkingLevelMap ? { thinkingLevelMap: card.thinkingLevelMap } : {}),
    input: card?.input ?? ["text", "image"],
    // Usage counts against the operator's own Claude plan, so Rakazo prices nothing: with no
    // positive rate, normalizePiUsage records the cost as unknown (null) rather than free.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: card?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    maxTokens: card?.maxTokens ?? DEFAULT_MAX_TOKENS,
  };
}

/**
 * Every Anthropic catalog model Claude Code can run, plus an explicit deployment model id when it
 * is not already in the bundled Anthropic catalog (such as an alias or newer model id).
 */
function claudeCodeCatalogModels(
  models: Models = createRuntimeModels(),
  extraModelId?: string,
): Model<Api>[] {
  const anthropic =
    models
      .getProviders()
      .find((provider) => provider.id === "anthropic")
      ?.getModels()
      .filter((entry) => catalogModelServesAgents({ provider: "anthropic", id: entry.id }))
      .map((entry) => claudeCodeModel(entry.id, models)) ?? [];
  const explicit = extraModelId?.trim();
  if (explicit && !anthropic.some((entry) => entry.id === explicit)) {
    return [claudeCodeModel(explicit, models), ...anthropic];
  }
  return anthropic;
}

/** Catalog entries for a host-authenticated or locally connected Claude Code CLI. */
export function claudeCodeCatalogEntries(defaultModelId?: string): ModelCatalogEntry[] {
  const anthropic = listPiCatalog().filter((entry) => entry.provider === "anthropic");
  const explicit = defaultModelId?.trim();
  const mapped: ModelCatalogEntry[] = anthropic.map((entry) => ({
    ...entry,
    provider: CLAUDE_CODE_PROVIDER_ID,
    providerName: CLAUDE_CODE_DISPLAY_NAME,
    auth: "cli",
    authHint: CLAUDE_CODE_HINT,
    billing: CLAUDE_CODE_BILLING,
    subscription: true,
    ...(explicit ? { recommended: entry.id === explicit } : {}),
  }));
  if (explicit && !mapped.some((entry) => entry.id === explicit)) {
    mapped.unshift({
      provider: CLAUDE_CODE_PROVIDER_ID,
      providerName: CLAUDE_CODE_DISPLAY_NAME,
      id: explicit,
      label: explicit,
      auth: "cli",
      authHint: CLAUDE_CODE_HINT,
      billing: CLAUDE_CODE_BILLING,
      subscription: true,
      recommended: true,
      images: true,
    });
  }
  return mapped;
}

/** Verifies the local `claude` CLI installation and sign-in and returns its available models. */
export async function probeClaudeCode(
  options: { signal?: AbortSignal } = {},
): Promise<ProbedCliModels> {
  try {
    await checkClaudeCode(workingFolder(), options.signal);
  } catch (error) {
    throw error instanceof ConnectionSetupError
      ? error
      : new ConnectionSetupError(errorMessage(error));
  }
  const anthropic = listPiCatalog().filter((entry) => entry.provider === "anthropic");
  return {
    models: anthropic.map((entry) => ({
      id: entry.id,
      label: entry.label,
      ...(entry.thinkingLevels ? { thinkingLevels: entry.thinkingLevels } : {}),
    })),
    defaultModelId: anthropic.find((entry) => entry.recommended)?.id ?? anthropic[0]?.id,
  };
}

export function claudeCodeProvider(
  models: Models,
  options: ClaudeCodeProviderOptions = {},
): Provider {
  const assertAllowed = async () => {
    const refusal = options.accessCheck
      ? await options.accessCheck()
      : "Claude Code runs only inside the Rakazo API and worker.";
    if (refusal) throw new Error(refusal);
  };
  const stream = (
    model: Model<Api>,
    context: TranscriptContext,
    streamOptions?: SimpleStreamOptions,
  ) =>
    lazyStream(model, async () => {
      const { streamClaudeCode } = await import("./stream.js");
      return streamClaudeCode(model, context, { ...streamOptions, assertAllowed });
    });
  return createProvider({
    id: CLAUDE_CODE_PROVIDER_ID,
    name: "Claude Code",
    auth: {
      apiKey: {
        name: "Claude Code sign-in on this server",
        // The CLI signs its own requests; Rakazo has no credential to resolve.
        resolve: async () => ({ auth: {}, source: "claude auth login" }),
      },
    },
    models: claudeCodeCatalogModels(models, options.modelId),
    api: { stream, streamSimple: stream },
  });
}

export function registerClaudeCodeProvider(
  models: MutableModels,
  options: ClaudeCodeProviderOptions = {},
): MutableModels {
  models.setProvider(claudeCodeProvider(models, options));
  return models;
}
