import type { Api, Model, ModelThinkingLevel, MutableModels } from "@earendil-works/pi-ai";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import { canonicalPiProviderId } from "@rakazo/contracts";

/** Apply provider protocol capabilities before catalog and runtime selection. */
export function applyPiModelCompatibility(models: MutableModels): MutableModels {
  // Pi's catalog predates Gemini Helium on Vertex; prefer its native entry once it ships.
  // https://aistudio.google.com/docs/whats-new-gemini-helium
  for (const target of GEMINI_HELIUM_TARGETS) {
    const endpoint = models.getProvider?.(target.provider);
    if (!endpoint) continue;
    const current = endpoint.getModels();
    const base = current.find((model) => model.id === target.baseId);
    if (!base || current.some((model) => model.id === target.id)) continue;
    const isGoogleApi = GOOGLE_APIS.has(base.api);
    const helium: Model<Api> = {
      ...base,
      id: target.id,
      name: target.name,
      ...(base.thinkingLevelMap
        ? { thinkingLevelMap: { ...base.thinkingLevelMap, minimal: "minimal" as const } }
        : {}),
      ...(isGoogleApi ? { compat: { ...base.compat, supportsStrictMode: true } } : {}),
    };
    const streamSimple =
      isGoogleApi && typeof endpoint.streamSimple === "function"
        ? endpoint.streamSimple.bind(endpoint)
        : undefined;
    models.setProvider({
      ...endpoint,
      getModels: () => [...current, helium],
      getAllModels: () => [...(endpoint.getAllModels?.() ?? current), helium],
      ...(streamSimple
        ? {
            // pi-ai 1.7.0 only detects thinkingLevel from Gemini IDs carrying a version number,
            // so gemini-helium would otherwise send thinkingBudget (rejected with HTTP 400).
            streamSimple: (model, context, options) => {
              if (model.id !== target.id || !GOOGLE_APIS.has(model.api)) {
                return streamSimple(model, context, options);
              }
              const previousOnPayload = options?.onPayload;
              return streamSimple(model, context, {
                ...options,
                async onPayload(payload, requestedModel) {
                  const patched = withHeliumThinkingLevel(
                    payload,
                    requestedModel,
                    options?.reasoning,
                  );
                  const replacement = await previousOnPayload?.(patched, requestedModel);
                  return replacement === undefined ? patched : replacement;
                },
              });
            },
          }
        : {}),
    });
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
const GOOGLE_EFFORTS = new Set(["minimal", "low", "medium", "high", "xhigh"]);

const GEMINI_HELIUM_TARGETS = [
  {
    provider: "google-vertex",
    baseId: "gemini-4-hydrogen",
    id: "gemini-helium",
    name: "Gemini Helium",
  },
] as const;

const GOOGLE_THINKING_LEVELS: Record<string, string> = {
  minimal: "MINIMAL",
  low: "LOW",
  medium: "MEDIUM",
  high: "HIGH",
  xhigh: "XHIGH",
};

function withHeliumThinkingLevel(
  payload: unknown,
  model: Model<Api>,
  reasoning?: ModelThinkingLevel,
): unknown {
  if (typeof payload !== "object" || payload === null) return payload;
  const params = payload as Record<string, unknown>;
  const config = params.config;
  if (typeof config !== "object" || config === null) return payload;
  const configRecord = config as Record<string, unknown>;
  const clamped = reasoning ? clampThinkingLevel(model, reasoning) : "off";
  const thinkingConfig =
    clamped === "off"
      ? {
          thinkingLevel: GOOGLE_THINKING_LEVELS[clampThinkingLevel(model, "off")] ?? "MINIMAL",
        }
      : {
          includeThoughts: true,
          thinkingLevel: GOOGLE_THINKING_LEVELS[clamped] ?? "HIGH",
        };
  return {
    ...params,
    config: { ...configRecord, thinkingConfig },
  };
}

function isSendableGoogleEffort(effort: string | null | undefined): boolean {
  return typeof effort !== "string" || GOOGLE_EFFORTS.has(effort.toLowerCase());
}

function hasUnsendableGoogleLevel(model: Model<Api>): boolean {
  return (
    GOOGLE_APIS.has(model.api) &&
    Object.values(model.thinkingLevelMap ?? {}).some((effort) => !isSendableGoogleEffort(effort))
  );
}
