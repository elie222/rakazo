import type { OAuthCredential } from "@earendil-works/pi-ai";
import type { MediaGenerationProvider, ModelUsageLookup } from "@rakazo/adapter-kit";
import type {
  ModelCatalogEntry,
  ModelOAuthSignInMode,
  ModelRoutingField,
  ThinkingLevel,
} from "@rakazo/contracts";
import { canonicalPiProviderId } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging";
import type { MediaModelList } from "../media/media-models.js";
import {
  antigravityCliEnabled,
  isAntigravityProfileId,
  removeAntigravityProfileDir,
} from "../providers/agent-cli/antigravity/antigravity-profiles.js";
import {
  ANTIGRAVITY_CLI_CREDENTIAL_SOURCE,
  ANTIGRAVITY_CLI_PROVIDER_ID,
} from "../providers/agent-cli/antigravity/provider-id.js";
import {
  OPENCODE_CLI_CREDENTIAL_SOURCE,
  OPENCODE_CLI_PROVIDER_ID,
} from "../providers/agent-cli/opencode/provider-id.js";
import {
  CLAUDE_CODE_CREDENTIAL_SOURCE,
  CLAUDE_CODE_PROVIDER_ID,
} from "../providers/cli-model/claude-code/provider-id.js";
import {
  OPENAI_IMAGE_MODELS,
  OpenAIMediaGenerationProvider,
} from "../providers/media/openai/openai-media.js";
import { OpenRouterMediaGenerationProvider } from "../providers/media/openrouter/openrouter-media.js";
import { openRouterMediaModels } from "../providers/media/openrouter/openrouter-media-models.js";
import { OpenRouterUsageLookup } from "./endpoints/openrouter-usage.js";

/**
 * What Rakazo knows about a model provider beyond the model registry it runs on. A provider
 * without an entry is used exactly as the registry describes it.
 */
export interface ModelProviderDefinition {
  preserveModelOrder?: true;
  /** Kept where the registry renamed a provider, so existing names stay. */
  displayName?: string;
  /** What a signed-in connection is called, by the plan people pay for. */
  subscriptionName?: string;
  subscriptionNameId?: string;
  /** The model a new connection preselects; only an exact catalog id. */
  recommendedModel?: string;
  /** What a new subscription sign-in runs, where the plan covers a stronger model than a key. */
  subscriptionModel?: { id: string; thinkingLevel: ThinkingLevel };
  /** Bundled or live-listed ids the provider refuses agent runs for every new account. */
  unservedModels?: readonly string[];
  /** A read-only authenticated endpoint that tells a rejected key from a valid one. */
  keyCheck?: {
    url: string;
    headers(apiKey: string): Record<string, string>;
    rejected(response: Response): Promise<boolean>;
  };
  /** A connection needs host configuration beyond an API key. */
  requiresHostConfiguration?: true;
  /** A deployment-wide key operators set in the environment, and the model it runs. */
  deployment?: { keyEnv: string; defaultModel: string };
  /** Optional authenticated recovery of a dispatched request. */
  usageLookup?: (apiKey: string) => ModelUsageLookup;
  /** Host credentials it can run on instead of a key, e.g. "AWS IAM". */
  hostCredentials?: {
    source: string;
    /** Resolved when a request is made, so the environment cannot report them up front. */
    resolvedAtRequest?: boolean;
  };
  /** Subscription sign-in Rakazo offers. */
  signIn?: {
    mode: ModelOAuthSignInMode;
    loginLabel: string;
    hint: string;
    billing: string;
    /** A setting the account must turn on first, or the provider refuses the sign-in. */
    setup?: ModelCatalogEntry["signInSetup"];
    /** Shown when a caller attempts API-key connection on a sign-in-only provider. */
    apiKeyRefusal?: string;
  };
  /** Local CLI profile storage managed by the provider CLI rather than stored API tokens. */
  cliProfile?: {
    enabled(): boolean;
    disabledMessage: string;
    requiresPersonalAccess: true;
    /**
     * The provider's terms forbid sharing or pooling a personal plan across people, so the server
     * keeps one account: a second connection is refused, and a turn never moves to another
     * connection of it, so accounts are never rotated or pooled.
     */
    singleAccount?: true;
    profileIdFromCredential(credential: OAuthCredential): string | undefined;
    removeProfile(profileId: string): Promise<void>;
  };
  /** Ids each connection supplies to route its requests. */
  routingFields?: ModelRoutingField[];
  /** A connection can ask that requests only reach endpoints that keep no prompts or replies. */
  dataRetentionControl?: true;
  /** An API key connection can also generate media, which bots then use instead of the hosted provider. */
  media?: {
    images?: MediaModelList;
    video?: MediaModelList;
    /** A model left out is the list's default. */
    create(connection: {
      apiKey: string;
      zeroDataRetention?: boolean;
      imageModel?: string;
      videoModel?: string;
    }): MediaGenerationProvider;
  };
}

const bearer = (apiKey: string) => ({ Authorization: `Bearer ${apiKey}` });
const unauthorized = async (response: Response) =>
  response.status === 401 || response.status === 403;

const openAIImages: MediaModelList = {
  defaultModel: OPENAI_IMAGE_MODELS[0]!,
  models: async () => OPENAI_IMAGE_MODELS.map(({ id, label }) => ({ id, label })),
};
const openRouterImages: MediaModelList = {
  defaultModel: { id: "openai/gpt-image-2", label: "OpenAI: GPT Image 2" },
  models: () => openRouterMediaModels("images"),
};
const openRouterVideo: MediaModelList = {
  defaultModel: { id: "google/veo-3.1-lite", label: "Google: Veo 3.1 Lite" },
  models: () => openRouterMediaModels("video"),
};

const subscriptionNames = {
  codex: /*i18n*/ { id: "XrwIDk", message: "ChatGPT subscription" },
  anthropic: /*i18n*/ { id: "oCbawp", message: "Claude subscription" },
};

export const modelProviders = {
  local: { requiresHostConfiguration: true },
  "openai-compatible": { preserveModelOrder: true },
  "openai-codex": {
    displayName: "OpenAI Codex",
    subscriptionName: subscriptionNames.codex.message,
    subscriptionNameId: subscriptionNames.codex.id,
    recommendedModel: "gpt-6.1-sol",
    subscriptionModel: { id: "gpt-6.1-sol", thinkingLevel: "low" },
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
      },
    },
  },
  openai: {
    recommendedModel: "gpt-6-luna",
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
    keyCheck: {
      url: "https://openrouter.ai/api/v1/key",
      headers: bearer,
      rejected: unauthorized,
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
    subscriptionModel: { id: "claude-opus-5-5", thinkingLevel: "low" },
    subscriptionName: subscriptionNames.anthropic.message,
    subscriptionNameId: subscriptionNames.anthropic.id,
    deployment: { keyEnv: "ANTHROPIC_API_KEY", defaultModel: "claude-sonnet-5" },
    signIn: {
      mode: "auth-url",
      loginLabel: "Sign in with Claude",
      hint: "Claude Pro/Max / key",
      // Button + "Or paste an API key" already explain the choices; no extra paragraph.
      billing: "",
    },
  },
  google: {
    recommendedModel: "gemini-4-hydrogen",
    // "No longer available to new users" (the 2.5 family).
    unservedModels: ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.5-pro"],
    keyCheck: {
      url: "https://generativelanguage.googleapis.com/v1beta/models",
      headers: (apiKey) => ({ "x-goog-api-key": apiKey }),
      // Invalid keys come back as HTTP 400 with a structured ErrorInfo reason.
      rejected: (response) =>
        response.status === 400 ? googleKeyWasRejected(response) : unauthorized(response),
    },
  },
  "google-vertex": {
    recommendedModel: "gemini-4-hydrogen",
    hostCredentials: { source: "Google Cloud" },
    routingFields: ["projectId", "region"],
  },
  // Retired, answered with "does not exist" / "no longer available".
  groq: {
    recommendedModel: "openai/gpt-oss-120b",
    unservedModels: ["llama-3.1-8b-instant", "llama-3.3-70b-versatile"],
  },
  minimax: { recommendedModel: "MiniMax-M3", unservedModels: ["MiniMax-M2.7"] },
  "github-copilot": {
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
    signIn: {
      mode: "device-code",
      loginLabel: "Sign in with SuperGrok or X Premium",
      hint: "SuperGrok / key",
      billing: "Sign in with SuperGrok or X Premium, or paste an xAI API key. Rakazo does not pay.",
    },
  },
  deepseek: {
    keyCheck: { url: "https://api.deepseek.com/models", headers: bearer, rejected: unauthorized },
    deployment: { keyEnv: "DEEPSEEK_API_KEY", defaultModel: "deepseek-flash" },
  },
  "cloudflare-workers-ai": { recommendedModel: "@cf/openai/gpt-oss-20b" },
  azure: { displayName: "Azure OpenAI" },
  // Also resolves EC2 instance roles through IMDS at request time.
  "amazon-bedrock": { hostCredentials: { source: "AWS IAM", resolvedAtRequest: true } },
  [CLAUDE_CODE_PROVIDER_ID]: {
    hostCredentials: { source: CLAUDE_CODE_CREDENTIAL_SOURCE, resolvedAtRequest: true },
  },
  [OPENCODE_CLI_PROVIDER_ID]: {
    hostCredentials: { source: OPENCODE_CLI_CREDENTIAL_SOURCE, resolvedAtRequest: true },
  },
  [ANTIGRAVITY_CLI_PROVIDER_ID]: {
    displayName: "Antigravity",
    subscriptionName: "Antigravity (Google)",
    recommendedModel: "gemini-4-neon",
    subscriptionModel: { id: "gemini-4-neon", thinkingLevel: "high" },
    hostCredentials: { source: ANTIGRAVITY_CLI_CREDENTIAL_SOURCE, resolvedAtRequest: true },
    signIn: {
      mode: "auth-url",
      loginLabel: "Sign in with Google (Antigravity CLI)",
      hint: "Google AI Pro/Ultra",
      billing:
        "Sign in with Google through the local Antigravity CLI (agy acp). Uses your Google subscription. Rakazo does not pay or read your Google tokens.",
      apiKeyRefusal: "Google Antigravity sign-in is required for this provider.",
    },
    cliProfile: {
      enabled: () => antigravityCliEnabled(),
      disabledMessage: "Antigravity CLI sign-in is not enabled on this server.",
      requiresPersonalAccess: true,
      // Google's Antigravity terms forbid sharing, pooling or reselling a personal
      // plan across people, so the server keeps one Google account and never rotates accounts.
      singleAccount: true,
      profileIdFromCredential: (credential) =>
        isAntigravityProfileId(credential.accountId) ? credential.accountId : undefined,
      removeProfile: (profileId) => removeAntigravityProfileDir(profileId),
    },
  },
} satisfies Record<string, ModelProviderDefinition>;

export function modelProviderDefinition(id: string): ModelProviderDefinition | undefined {
  return Object.hasOwn(modelProviders, id)
    ? (modelProviders as Record<string, ModelProviderDefinition>)[id]
    : undefined;
}

export function modelProviderCliProfile(
  provider: string,
): ModelProviderDefinition["cliProfile"] | undefined {
  return modelProviderDefinition(canonicalPiProviderId(provider))?.cliProfile;
}

/** Whether the provider allows only one connected account on the server. */
export function isSingleAccountModelProvider(provider: string): boolean {
  return modelProviderCliProfile(provider)?.singleAccount === true;
}

export async function cleanupProviderCliProfile(
  provider: string,
  credential: OAuthCredential,
): Promise<void> {
  const cliProfile = modelProviderCliProfile(provider);
  const profileId = cliProfile?.profileIdFromCredential(credential);
  if (cliProfile && profileId) {
    await bestEffort("remove provider cli profile", cliProfile.removeProfile(profileId));
  }
}

async function googleKeyWasRejected(response: Response): Promise<boolean> {
  const reader = response.body?.getReader();
  if (!reader) return false;
  try {
    const decoder = new TextDecoder();
    let text = "";
    let bytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 4096) return false;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    const body = JSON.parse(text) as { error?: { details?: Array<{ reason?: string }> } };
    return (
      Array.isArray(body.error?.details) &&
      body.error.details.some((detail) => detail?.reason === "API_KEY_INVALID")
    );
  } catch {
    return false;
  } finally {
    void bestEffort("cancel key check response", reader.cancel());
    reader.releaseLock();
  }
}
