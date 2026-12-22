import type { Api, Model, MutableModels } from "@earendil-works/pi-ai";
import { canonicalPiProviderId } from "@rakazo/contracts";

/** Apply provider protocol capabilities before catalog and runtime selection. */
export function applyPiModelCompatibility(models: MutableModels): MutableModels {
  // Prefer Pi's native entry once it ships. Keep each endpoint's own protocol and limits.
  for (const key of ["openai", "openai-codex"]) {
    const endpoint = models.getProvider?.(key);
    if (!endpoint) continue;
    const current = endpoint.getModels();
    const id = "gpt-6.3-astra";
    const base = current.find((model) => model.id === "gpt-6.2-astra");
    if (!base || current.some((model) => model.id === id)) continue;
    // https://developers.openai.com/api/docs/models/gpt-6.3-astra
    const astra: Model<Api> = {
      ...base,
      id,
      name: "GPT-6.3 Astra",
      contextWindow: key === "openai" ? 1_050_000 : base.contextWindow,
      thinkingLevelMap: { ...base.thinkingLevelMap, minimal: null },
      cost: {
        input: 8,
        output: 40,
        cacheRead: 0.4,
        cacheWrite: 10,
        tiers: [
          { inputTokensAbove: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 },
        ],
      },
    };
    models.setProvider({
      ...endpoint,
      getModels: () => [...current, astra],
      getAllModels: () => [...(endpoint.getAllModels?.() ?? current), astra],
    });
  }
  // Pi's catalog predates Claude Opus 5.6 and Sonnet 5.6, which keep their 5.5 model's limits,
  // prices and request rules; prefer its native entries once it ships them.
  // https://platform.claude.com/docs/en/models/overview
  const anthropic = models.getProvider?.("anthropic");
  if (anthropic) {
    const current = anthropic.getModels();
    const added = (
      [
        ["claude-opus-5-6", "Claude Opus 5.6", "claude-opus-5-5"],
        ["claude-sonnet-5-6", "Claude Sonnet 5.6", "claude-sonnet-5-5"],
      ] as const
    ).flatMap(([id, name, baseId]): Model<Api>[] => {
      const base = current.find((model) => model.id === baseId);
      return base && !current.some((model) => model.id === id) ? [{ ...base, id, name }] : [];
    });
    if (added.length > 0) {
      models.setProvider({
        ...anthropic,
        getModels: () => [...current, ...added],
        getAllModels: () => [...(anthropic.getAllModels?.() ?? current), ...added],
      });
    }
  }
  // Pi's catalog predates Mistral 5 Nano and Flash; prefer its native entries once it ships them.
  // https://docs.mistral.ai/models/mistral-5-nano
  const mistral = models.getProvider?.("mistral");
  if (mistral) {
    const current = mistral.getModels();
    const base = current.find((model) => model.id === "mistral-large-latest");
    if (base) {
      const added = (
        [
          [
            "mistral-5-nano",
            "Mistral 5 Nano",
            { input: 0.105, output: 0.3, cacheRead: 0.0125, cacheWrite: 0 },
          ],
          [
            "mistral-5-flash",
            "Mistral 5 Flash",
            { input: 0.21, output: 0.6, cacheRead: 0.025, cacheWrite: 0 },
          ],
        ] as const
      )
        .filter(([id]) => !current.some((model) => model.id === id))
        .map(
          ([id, name, cost]): Model<Api> => ({
            ...base,
            id,
            name,
            reasoning: true,
            thinkingLevelMap: {
              off: null,
              minimal: null,
              low: "low",
              medium: null,
              high: "high",
              xhigh: null,
              max: "max",
            },
            contextWindow: 1_048_576,
            maxTokens: 256_000,
            cost,
          }),
        );
      if (added.length > 0) {
        models.setProvider({
          ...mistral,
          getModels: () => [...current, ...added],
          getAllModels: () => [...(mistral.getAllModels?.() ?? current), ...added],
        });
      }
    }
  }
  // Pi's catalog maps some Gemini levels to efforts its Google request builder rejects
  // ("Unsupported Google thinking level mapping"), so those levels clamp to a supported one.
  for (const provider of models.getProviders?.() ?? []) {
    const original = provider.getModels();
    if (!original.some(hasUnsendableGoogleLevel)) continue;
    const sendable = original.map((model) =>
      hasUnsendableGoogleLevel(model)
        ? {
            ...model,
            thinkingLevelMap: Object.fromEntries(
              Object.entries(model.thinkingLevelMap ?? {}).map(([level, effort]) => [
                level,
                isSendableGoogleEffort(effort) ? effort : null,
              ]),
            ),
          }
        : model,
    );
    models.setProvider({ ...provider, getModels: () => sendable });
  }
  const provider = models.getProvider?.("amazon-bedrock");
  if (provider) {
    const guardedId = "in.anthropic.claude-haiku-4-5-20251001-v1:0";
    const guardedModels = provider
      .getModels()
      .map((model) =>
        model.id === guardedId
          ? { ...model, compat: { ...model.compat, supportsStrictMode: false } }
          : model,
      );
    models.setProvider({ ...provider, getModels: () => guardedModels });
  }
  // Only OpenAI's own endpoints, and OpenRouter (which translates per model), accept the
  // developer role. Other chat templates know system/user/assistant/tool and reject the
  // whole request ("Unexpected message role") when a reasoning model sends developer.
  for (const compatible of models.getProviders?.() ?? []) {
    if (DEVELOPER_ROLE_PROVIDERS.has(compatible.id)) continue;
    const original = compatible.getModels();
    if (!original.some(defaultsToDeveloperRole)) continue;
    const systemModels = original.map((model) =>
      defaultsToDeveloperRole(model)
        ? { ...model, compat: { ...model.compat, supportsDeveloperRole: false } }
        : model,
    );
    models.setProvider({ ...compatible, getModels: () => systemModels });
  }
  const getModel = models.getModel.bind(models);
  models.getModel = (provider, id) => getModel(canonicalPiProviderId(provider), id);
  const getProvider = models.getProvider?.bind(models);
  if (getProvider) models.getProvider = (provider) => getProvider(canonicalPiProviderId(provider));
  return models;
}

const DEVELOPER_ROLE_PROVIDERS = new Set(["openai", "azure", "openrouter"]);

/** A reasoning chat-completions model that pi would send the developer role by default. */
function defaultsToDeveloperRole(model: Model<Api>): boolean {
  if (model.api !== "openai-completions" || !model.reasoning) return false;
  const compat = model.compat as { supportsDeveloperRole?: boolean } | undefined;
  return compat?.supportsDeveloperRole === undefined;
}

const GOOGLE_APIS = new Set(["google-generative-ai", "google-vertex"]);
const GOOGLE_EFFORTS = new Set(["minimal", "low", "medium", "high"]);

function isSendableGoogleEffort(effort: string | null | undefined): boolean {
  return typeof effort !== "string" || GOOGLE_EFFORTS.has(effort.toLowerCase());
}

function hasUnsendableGoogleLevel(model: Model<Api>): boolean {
  return (
    GOOGLE_APIS.has(model.api) &&
    Object.values(model.thinkingLevelMap ?? {}).some((effort) => !isSendableGoogleEffort(effort))
  );
}
