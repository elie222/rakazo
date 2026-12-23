import type { Model, MutableModels, Provider } from "@earendil-works/pi-ai";
import { createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { inputModalities } from "../../../models/model-modalities.js";

export const DIGITALOCEAN_MODEL_PROVIDER_ID = "digitalocean";
export const DIGITALOCEAN_TOKEN_ENV = "DIGITALOCEAN_TOKEN";
const BASE_URL = "https://inference.do-ai.run/v1";

type Price = Model<"openai-completions">["cost"];

/**
 * A few serverless inference models to start from; the account's live model list adds the rest.
 * A new account's tier refuses the OpenAI and Anthropic models, so the defaults are open models.
 * Limits and prices: https://docs.digitalocean.com/products/inference/details/models/ and
 * https://docs.digitalocean.com/products/inference/details/pricing/
 */
const MODELS: {
  id: string;
  name: string;
  images: boolean;
  reasoning: boolean;
  cost: Price;
}[] = [
  {
    id: "openai-gpt-6.2-sol",
    name: "OpenAI GPT-6.2 Sol",
    images: true,
    reasoning: true,
    cost: {
      input: 2,
      output: 10,
      cacheRead: 0.1,
      cacheWrite: 2,
      tiers: [{ inputTokensAbove: 272_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 4 }],
    },
  },
  {
    id: "anthropic-claude-sonnet-5.5",
    name: "Claude Sonnet 5.5",
    images: false,
    reasoning: false,
    cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2 },
  },
  {
    id: "anthropic-claude-5.5-haiku",
    name: "Claude Haiku 5.5",
    images: false,
    reasoning: false,
    cost: {
      input: 0.1,
      output: 0.5,
      cacheRead: 0.01,
      cacheWrite: 0.1,
      tiers: [
        { inputTokensAbove: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.5 },
      ],
    },
  },
  {
    id: "kimi-k2.6",
    name: "Kimi K2.6",
    images: true,
    reasoning: true,
    cost: { input: 0.95, output: 4, cacheRead: 0.19, cacheWrite: 0.95 },
  },
  {
    id: "glm-5.3-flash",
    name: "GLM-5.3 Flash",
    images: true,
    reasoning: false,
    cost: { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0.15 },
  },
];

function model(entry: (typeof MODELS)[number]): Model<"openai-completions"> {
  return {
    id: entry.id,
    name: entry.name,
    api: "openai-completions",
    provider: DIGITALOCEAN_MODEL_PROVIDER_ID,
    baseUrl: BASE_URL,
    reasoning: entry.reasoning,
    // Requests reach several model makers, so only the standard system role is sent.
    compat: entry.reasoning
      ? { supportsDeveloperRole: false, supportsReasoningEffort: true, thinkingFormat: "openai" }
      : { supportsDeveloperRole: false, supportsReasoningEffort: false },
    // Sol has no "none" effort; levels past high are not documented for chat completions.
    ...(entry.reasoning
      ? { thinkingLevelMap: { off: null, minimal: null, xhigh: null, max: null } }
      : {}),
    input: inputModalities(entry.images),
    cost: entry.cost,
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  };
}

/** DigitalOcean serverless inference: an OpenAI-compatible endpoint any DigitalOcean API token can call. */
function digitalOceanModelProvider(): Provider {
  return createProvider({
    id: DIGITALOCEAN_MODEL_PROVIDER_ID,
    name: "DigitalOcean",
    baseUrl: BASE_URL,
    auth: {
      apiKey: {
        name: "DigitalOcean API token",
        resolve: async ({ ctx, credential, signal }) => {
          signal.throwIfAborted();
          if (credential?.key)
            return { auth: { apiKey: credential.key }, source: "stored credential" };
          const value = await ctx.env(DIGITALOCEAN_TOKEN_ENV);
          return value ? { auth: { apiKey: value }, source: DIGITALOCEAN_TOKEN_ENV } : undefined;
        },
      },
    },
    models: MODELS.map(model),
    api: openAICompletionsApi(),
  });
}

export function registerDigitalOceanModelProvider(models: MutableModels): MutableModels {
  models.setProvider?.(digitalOceanModelProvider());
  return models;
}
