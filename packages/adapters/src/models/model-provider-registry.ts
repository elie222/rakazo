import type { MediaGenerationProvider, ModelUsageLookup } from "@rakazo/adapter-kit";
import type {
  ModelCatalogEntry,
  ModelOAuthSignInMode,
  ModelRoutingField,
  ThinkingLevel,
} from "@rakazo/contracts";
import { GOOGLE_KEY_AUTHENTICATION_ERROR, MODEL_KEY_REJECTED_ERROR } from "@rakazo/contracts";
import { readBoundedJsonResponse, requestDeadline } from "@rakazo/core";
import type { PlanLimitsProvider } from "../billing/plan-limits-providers.js";
import {
  chatGptPlanLimitsProvider,
  claudePlanLimitsProvider,
} from "../billing/plan-limits-providers.js";
import type { MediaModelList } from "../media/media-models.js";
import { ANTIGRAVITY_SIGN_IN_COMMAND } from "../providers/agent-cli/antigravity/antigravity-agent.js";
import {
  ANTIGRAVITY_CLI_CREDENTIAL_SOURCE,
  ANTIGRAVITY_CLI_PROVIDER_ID,
} from "../providers/agent-cli/antigravity/provider-id.js";
import {
  KIMI_CODE_CLI_CREDENTIAL_SOURCE,
  KIMI_CODE_CLI_PROVIDER_ID,
  KIMI_CODE_SIGN_IN_COMMAND,
} from "../providers/agent-cli/kimi-code/provider-id.js";
import { MISTRAL_VIBE_SIGN_IN_COMMAND } from "../providers/agent-cli/mistral-vibe/mistral-vibe-agent.js";
import {
  MISTRAL_VIBE_CLI_CREDENTIAL_SOURCE,
  MISTRAL_VIBE_CLI_PROVIDER_ID,
} from "../providers/agent-cli/mistral-vibe/provider-id.js";
import {
  OPENCODE_CLI_CREDENTIAL_SOURCE,
  OPENCODE_CLI_PROVIDER_ID,
  OPENCODE_SIGN_IN_COMMAND,
} from "../providers/agent-cli/opencode/provider-id.js";
import {
  CLAUDE_CODE_CREDENTIAL_SOURCE,
  CLAUDE_CODE_PROVIDER_ID,
  CLAUDE_CODE_SIGN_IN_COMMAND,
} from "../providers/cli-model/claude-code/provider-id.js";
import {
  OPENAI_IMAGE_MODELS,
  OpenAIMediaGenerationProvider,
} from "../providers/media/openai/openai-media.js";
import {
  OPENAI_CODEX_IMAGE_MODELS,
  OpenAICodexMediaGenerationProvider,
} from "../providers/media/openai-codex/openai-codex-media.js";
import { OpenRouterMediaGenerationProvider } from "../providers/media/openrouter/openrouter-media.js";
import { openRouterMediaModels } from "../providers/media/openrouter/openrouter-media-models.js";
import {
  DIGITALOCEAN_MODEL_PROVIDER_ID,
  DIGITALOCEAN_TOKEN_ENV,
} from "../providers/model/digitalocean/digitalocean-model-provider.js";
import { groqRequestContextWindow } from "../providers/model/groq/request-budget.js";
import { OpenRouterUsageLookup } from "./endpoints/openrouter-usage.js";

/**
 * What Rakazo knows about a model provider beyond the model registry it runs on. A provider
 * without an entry is used exactly as the registry describes it.
 */
export interface ModelProviderDefinition {
  inlineMedia?: (modelId: string, api: string) => readonly string[] | undefined;
  preserveModelOrder?: true;
  /** Kept where the registry renamed a provider, so existing names stay. */
  displayName?: string;
  /** What a signed-in connection is called, by the plan people pay for. */
  subscriptionName?: string;
  subscriptionNameId?: string;
  /** The model a new connection preselects; only an exact catalog id. */
  recommendedModel?: string;
  /** A small, cheap model that checks actions in Auto when nobody chose an approval model. */
  reviewModel?: string;
  /** How the provider's keys start, shown in an empty key field. */
  keyPlaceholder?: string;
  /** What a new subscription sign-in runs, where the plan covers a stronger model than a key. */
  subscriptionModel?: { id: string; thinkingLevel: ThinkingLevel };
  /** Bundled or live-listed ids the provider refuses agent runs for every new account. */
  unservedModels?: readonly string[];
  /** A read-only authenticated endpoint that tells a rejected key from a valid one. */
  keyCheck?: {
    url: string;
    headers(apiKey: string): Record<string, string>;
    rejection(response: Response, signal: AbortSignal): Promise<string | undefined>;
  };
  /** A connection needs host configuration beyond an API key. */
  requiresHostConfiguration?: true;
  /** A deployment-wide key operators set in the environment, and the model it runs. */
  deployment?: { keyEnv: string; defaultModel: string };
  /** Optional authenticated recovery of a dispatched request. */
  usageLookup?: (apiKey: string) => ModelUsageLookup;
  /** The context window to use after the provider reports a smaller account request limit. */
  requestContextWindow?(
    status: number | undefined,
    diagnostic: string | undefined,
    currentWindow: number,
  ): number | undefined;
  /** Host credentials it can run on instead of a key, e.g. "AWS IAM". */
  hostCredentials?: {
    source: string;
    /** Resolved when a request is made, so the environment cannot report them up front. */
    resolvedAtRequest?: boolean;
  };
  /** Host-local personal CLI connection offered in Settings → Models on eligible personal installs. */
  cliConnection?: {
    displayName: string;
    hint: string;
    billing: string;
    signInCommand: string;
  };
  /** Subscription sign-in Rakazo offers. */
  signIn?: {
    mode: ModelOAuthSignInMode;
    loginLabel: string;
    hint: string;
    billing: string;
    /** A setting the account must turn on first, or the provider refuses the sign-in. */
    setup?: ModelCatalogEntry["signInSetup"];
    /** Fixed lifetime of a subscription sign-in before the user must sign in again. */
    lifetimeMs?: number;
    /** How far ahead of expiry to warn the user and offer to sign in again. */
    warnBeforeMs?: number;
  };
  /** Trustworthy provider-reported subscription allowance reader for OAuth connections. */
  planLimits?: PlanLimitsProvider;
  /** Ids each connection supplies to route its requests. */
  routingFields?: ModelRoutingField[];
  /** A connection can ask that requests only reach endpoints that keep no prompts or replies. */
  dataRetentionControl?: true;
  /** A connection can also generate media, which bots then use instead of the hosted provider. */
  media?:
    | {
        images: "manual";
        video?: never;
        supportsMainModel?: never;
        create(connection: {
          apiKey: string;
          imageModel: string;
          baseUrl: string;
          gatewayFetch: typeof fetch;
        }): MediaGenerationProvider;
      }
    | {
        images?: MediaModelList;
        video?: MediaModelList;
        /** True when this main chat model itself generates images (e.g. via a built-in tool). */
        supportsMainModel?: (modelId: string) => boolean;
        /** A model left out is the list's default. */
        create(connection: {
          apiKey: string;
          accountId?: string;
          zeroDataRetention?: boolean;
          imageModel?: string;
          videoModel?: string;
        }): MediaGenerationProvider;
      };
}

const bearer = (apiKey: string) => ({ Authorization: `Bearer ${apiKey}` });
const unauthorized = async (response: Response) =>
  response.status === 401 || response.status === 403 ? MODEL_KEY_REJECTED_ERROR : undefined;

const openAICodexImages: MediaModelList = {
  defaultModel: OPENAI_CODEX_IMAGE_MODELS[0]!,
  models: async () => OPENAI_CODEX_IMAGE_MODELS.map(({ id, label }) => ({ id, label })),
};
const openAIImages: MediaModelList = {
  defaultModel: OPENAI_IMAGE_MODELS[0]!,
  models: async () => OPENAI_IMAGE_MODELS.map(({ id, label }) => ({ id, label })),
};
const openRouterImages: MediaModelList = {
  defaultModel: { id: "openai/gpt-image-2", label: "OpenAI: GPT Image 2" },
  models: () => openRouterMediaModels("images"),
};
const openRouterVideo: MediaModelList = {
  defaultModel: { id: "meta/muse-video-2", label: "Meta: Muse Video 2" },
  models: () => openRouterMediaModels("video"),
};

const subscriptionNames = {
  codex: /*i18n*/ { id: "XrwIDk", message: "ChatGPT subscription" },
  anthropic: /*i18n*/ { id: "oCbawp", message: "Claude subscription" },
};

export const modelProviders = {
  local: { requiresHostConfiguration: true },
  "openai-compatible": {
    preserveModelOrder: true,
    media: {
      images: "manual",
      create: (connection) => new OpenAIMediaGenerationProvider(connection),
    },
  },
  "openai-codex": {
    displayName: "OpenAI Codex",
    subscriptionName: subscriptionNames.codex.message,
    subscriptionNameId: subscriptionNames.codex.id,
    recommendedModel: "gpt-6.2-sol",
    reviewModel: "gpt-6-luna",
    subscriptionModel: { id: "gpt-6.2-sol", thinkingLevel: "low" },
    signIn: {
      mode: "device-code",
      loginLabel: "Sign in with ChatGPT",
      hint: "ChatGPT Plus/Pro",
      billing:
        "Sign in with ChatGPT Plus or Pro. Uses your OpenAI subscription. Rakazo does not pay.",
      setup: {
        label: "Turn on device code sign-in in ChatGPT security settings",
        url: "https://chatgpt.com/#settings/Security",
        note: "Workspace accounts need an admin to turn this on.",
        noteUrl: "https://chatgpt.com/admin/permissions",
      },
    },
    planLimits: chatGptPlanLimitsProvider,
    media: {
      images: openAICodexImages,
      supportsMainModel: (modelId) =>
        OPENAI_CODEX_IMAGE_MODELS.some((model) => model.id === modelId),
      create: ({ apiKey, accountId, imageModel }) =>
        new OpenAICodexMediaGenerationProvider({
          accessToken: apiKey,
          accountId,
          imageModel: imageModel ?? openAICodexImages.defaultModel.id,
        }),
    },
  },
  openai: {
    inlineMedia: (id, api) =>
      api === "openai-responses" && id === "gpt-6.3-astra"
        ? ["audio/mpeg", "audio/wav"]
        : undefined,
    recommendedModel: "gpt-6-luna",
    reviewModel: "gpt-6-luna",
    media: {
      images: openAIImages,
      create: ({ apiKey, imageModel }) =>
        new OpenAIMediaGenerationProvider({
          apiKey,
          imageModel: imageModel ?? openAIImages.defaultModel.id,
        }),
    },
  },
  openrouter: {
    usageLookup: (apiKey: string) => new OpenRouterUsageLookup(apiKey),
    recommendedModel: "anthropic/claude-haiku-5.5",
    reviewModel: "anthropic/claude-haiku-5.5",
    keyCheck: {
      url: "https://openrouter.ai/api/v1/key",
      headers: bearer,
      rejection: unauthorized,
    },
    deployment: { keyEnv: "OPENROUTER_API_KEY", defaultModel: "anthropic/claude-haiku-5.5" },
    dataRetentionControl: true,
    media: {
      images: openRouterImages,
      video: openRouterVideo,
      create: ({ apiKey, zeroDataRetention, imageModel, videoModel }) =>
        new OpenRouterMediaGenerationProvider({
          apiKey,
          zeroDataRetention,
          imageModel: imageModel ?? openRouterImages.defaultModel.id,
          videoModel: videoModel ?? openRouterVideo.defaultModel.id,
        }),
    },
  },
  anthropic: {
    recommendedModel: "claude-haiku-5-5",
    reviewModel: "claude-haiku-5-5",
    subscriptionModel: { id: "claude-opus-5-6", thinkingLevel: "low" },
    subscriptionName: subscriptionNames.anthropic.message,
    subscriptionNameId: subscriptionNames.anthropic.id,
    deployment: { keyEnv: "ANTHROPIC_API_KEY", defaultModel: "claude-sonnet-5-6" },
    signIn: {
      mode: "auth-url",
      loginLabel: "Sign in with Claude",
      hint: "Claude Pro/Max / key",
      // Button + "Or paste an API key" already explain the choices; no extra paragraph.
      billing: "",
      // Claude subscription sign-ins expire after ~4 weeks regardless of use.
      lifetimeMs: 28 * 24 * 60 * 60 * 1000,
      warnBeforeMs: 4 * 24 * 60 * 60 * 1000,
    },
    planLimits: claudePlanLimitsProvider,
  },
  google: {
    inlineMedia: (id, api) =>
      api === "google-generative-ai" &&
      [
        "gemini-helium",
        "gemini-4-hydrogen",
        "gemini-3.8-flash",
        "gemini-3.7-flash",
        "gemini-3.6-flash",
        "gemini-3.5-flash",
        "gemini-3.5-flash-lite",
        "gemini-3.1-flash-lite",
        "gemini-3.1-pro-preview",
        "gemini-3-flash-preview",
        "gemini-2.5-flash",
        "gemini-2.5-flash-lite",
        "gemini-2.5-pro",
      ].includes(id)
        ? ["audio/mpeg", "audio/wav", "audio/ogg", "video/mp4", "video/quicktime", "video/3gpp"]
        : undefined,
    recommendedModel: "gemini-4-hydrogen",
    // "No longer available to new users" (the 2.5 family).
    unservedModels: ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.5-pro"],
    keyCheck: {
      url: "https://generativelanguage.googleapis.com/v1beta/models",
      headers: (apiKey) => ({ "x-goog-api-key": apiKey }),
      rejection: googleKeyRejection,
    },
  },
  "google-vertex": {
    recommendedModel: "gemini-4-hydrogen",
    hostCredentials: { source: "Google Cloud" },
    routingFields: ["projectId", "region"],
  },
  // Retired, answered with "does not exist" / "no longer available".
  groq: {
    requestContextWindow: groqRequestContextWindow,
    recommendedModel: "openai/gpt-oss-120b",
    unservedModels: ["llama-3.1-8b-instant", "llama-3.3-70b-versatile"],
  },
  minimax: { recommendedModel: "MiniMax-M3", unservedModels: ["MiniMax-M2.7"] },
  "minimax-cn": { recommendedModel: "MiniMax-M3" },
  mistral: { recommendedModel: "mistral-large-latest" },
  moonshotai: { recommendedModel: "kimi-k3.1-pro" },
  "moonshotai-cn": { recommendedModel: "kimi-k3.1-pro" },
  "kimi-coding": { recommendedModel: "k3.1-pro" },
  zai: { recommendedModel: "glm-5.4" },
  "zai-coding-cn": { recommendedModel: "glm-5.4" },
  "vercel-ai-gateway": { recommendedModel: "anthropic/claude-haiku-5.5" },
  "cloudflare-ai-gateway": { recommendedModel: "claude-haiku-5-5" },
  opencode: { recommendedModel: "claude-haiku-5-5" },
  "opencode-go": { recommendedModel: "claude-haiku-5-5" },
  huggingface: { recommendedModel: "deepseek-ai/DeepSeek-V4.1-Flash" },
  baseten: { recommendedModel: "deepseek-ai/DeepSeek-V4.1-Flash-1214" },
  nvidia: { recommendedModel: "nvidia/nemotron-3.5-lightning-30b-a3b" },
  "qwen-token-plan": { recommendedModel: "deepseek-v4.1-flash" },
  "qwen-token-plan-cn": { recommendedModel: "deepseek-v4.1-flash" },
  "qwen-token-plan-individual": { recommendedModel: "deepseek-v4.1-flash" },
  "qwen-token-plan-individual-cn": { recommendedModel: "deepseek-v4.1-flash" },
  "github-copilot": {
    recommendedModel: "claude-sonnet-5.5",
    // "Not available for integrator", the Copilot integration the registry identifies as.
    unservedModels: ["gemini-3.7-flash", "grok-4.5", "mai-code-1-flash-picker"],
    signIn: {
      mode: "device-code",
      loginLabel: "Sign in with GitHub Copilot",
      hint: "Copilot",
      billing: "Sign in with GitHub Copilot. Uses your Copilot subscription. Rakazo does not pay.",
    },
  },
  xai: {
    recommendedModel: "grok-4.7",
    signIn: {
      mode: "device-code",
      loginLabel: "Sign in with SuperGrok or X Premium",
      hint: "SuperGrok / key",
      billing: "Sign in with SuperGrok or X Premium, or paste an xAI API key. Rakazo does not pay.",
    },
  },
  deepseek: {
    keyCheck: { url: "https://api.deepseek.com/models", headers: bearer, rejection: unauthorized },
    deployment: { keyEnv: "DEEPSEEK_API_KEY", defaultModel: "deepseek-flash" },
    reviewModel: "deepseek-flash",
  },
  [DIGITALOCEAN_MODEL_PROVIDER_ID]: {
    recommendedModel: "kimi-k2.6",
    reviewModel: "glm-5.3-flash",
    keyPlaceholder: "dop_v1_…",
    keyCheck: {
      url: "https://inference.do-ai.run/v1/models",
      headers: bearer,
      rejection: unauthorized,
    },
    deployment: { keyEnv: DIGITALOCEAN_TOKEN_ENV, defaultModel: "kimi-k2.6" },
  },
  "cloudflare-workers-ai": { recommendedModel: "@cf/openai/gpt-oss-20b" },
  azure: { displayName: "Azure OpenAI", recommendedModel: "gpt-6-luna" },
  // Also resolves EC2 instance roles through IMDS at request time.
  "amazon-bedrock": {
    recommendedModel: "global.anthropic.claude-haiku-5-5",
    hostCredentials: { source: "AWS IAM", resolvedAtRequest: true },
  },
  [CLAUDE_CODE_PROVIDER_ID]: {
    hostCredentials: { source: CLAUDE_CODE_CREDENTIAL_SOURCE, resolvedAtRequest: true },
    cliConnection: {
      displayName: "Claude Code (CLI)",
      hint: "Claude Code (local CLI)",
      billing: "Uses your local Claude Code CLI sign-in and Claude plan. Rakazo does not pay.",
      signInCommand: CLAUDE_CODE_SIGN_IN_COMMAND,
    },
  },
  [OPENCODE_CLI_PROVIDER_ID]: {
    hostCredentials: { source: OPENCODE_CLI_CREDENTIAL_SOURCE, resolvedAtRequest: true },
    cliConnection: {
      displayName: "OpenCode (CLI)",
      hint: "OpenCode (local CLI)",
      billing: "Uses your local OpenCode CLI sign-in and plans. Rakazo does not pay.",
      signInCommand: OPENCODE_SIGN_IN_COMMAND,
    },
  },
  [ANTIGRAVITY_CLI_PROVIDER_ID]: {
    hostCredentials: { source: ANTIGRAVITY_CLI_CREDENTIAL_SOURCE, resolvedAtRequest: true },
    cliConnection: {
      displayName: "Gemini (Antigravity CLI)",
      hint: "Gemini plan (local CLI)",
      billing: "Uses your local Antigravity CLI sign-in and Google plan. Rakazo does not pay.",
      signInCommand: ANTIGRAVITY_SIGN_IN_COMMAND,
    },
  },
  [KIMI_CODE_CLI_PROVIDER_ID]: {
    hostCredentials: { source: KIMI_CODE_CLI_CREDENTIAL_SOURCE, resolvedAtRequest: true },
    cliConnection: {
      displayName: "Kimi Code (CLI)",
      hint: "Kimi Code (local CLI)",
      billing: "Uses your local Kimi Code CLI sign-in and Kimi plan. Rakazo does not pay.",
      signInCommand: KIMI_CODE_SIGN_IN_COMMAND,
    },
  },
  [MISTRAL_VIBE_CLI_PROVIDER_ID]: {
    hostCredentials: { source: MISTRAL_VIBE_CLI_CREDENTIAL_SOURCE, resolvedAtRequest: true },
    cliConnection: {
      displayName: "Mistral Vibe (CLI)",
      hint: "Mistral Vibe (local CLI)",
      billing: "Uses your local Mistral Vibe CLI sign-in and Mistral account. Rakazo does not pay.",
      signInCommand: MISTRAL_VIBE_SIGN_IN_COMMAND,
    },
  },
} satisfies Record<string, ModelProviderDefinition>;

export function modelProviderDefinition(id: string): ModelProviderDefinition | undefined {
  return Object.hasOwn(modelProviders, id)
    ? (modelProviders as Record<string, ModelProviderDefinition>)[id]
    : undefined;
}

async function googleKeyRejection(
  response: Response,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (response.status === 401) {
    // The status already establishes rejection. The body only adds recovery guidance.
    const deadline = requestDeadline(1_000, "Google key rejection details timed out.", signal);
    try {
      return (await googleErrorHasReason(
        response,
        "ACCESS_TOKEN_TYPE_UNSUPPORTED",
        deadline.signal,
      ))
        ? GOOGLE_KEY_AUTHENTICATION_ERROR
        : MODEL_KEY_REJECTED_ERROR;
    } finally {
      deadline.dispose();
    }
  }
  if (
    response.status === 400 &&
    (await googleErrorHasReason(response, "API_KEY_INVALID", signal))
  ) {
    return MODEL_KEY_REJECTED_ERROR;
  }
  return unauthorized(response);
}

async function googleErrorHasReason(
  response: Response,
  reason: string,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const body = await readBoundedJsonResponse<{
      error?: { details?: Array<{ reason?: string }> };
    }>(response, 4096, signal);
    return (
      Array.isArray(body.error?.details) &&
      body.error.details.some((detail) => detail?.reason === reason)
    );
  } catch {
    return false;
  }
}
