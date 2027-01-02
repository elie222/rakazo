import * as z from "zod";
import { Id, ThinkingLevelSchema } from "../ids.js";
import { SettingsScopeSchema } from "../settings-scope.js";
import { ModelHeadersSchema } from "./model-headers.js";

/** Default maximum number of completion tokens for an OpenAI-compatible connection. */
export const DEFAULT_MODEL_MAX_TOKENS = 4_096;

/** Fallback context window for OpenAI-compatible connections that do not report a size (e.g. Ollama, LM Studio, vLLM). */
export const DEFAULT_MODEL_CONTEXT_WINDOW = 262_144;

export const MAX_MODEL_CONTEXT_WINDOW = 2_147_483_647;

/**
 * Output limits follow the model; the only fixed bound is the context ceiling, and a connection's
 * limit must still leave room for input (`modelOutputLeavesInputRoom`).
 */
export const MAX_MODEL_MAX_TOKENS = MAX_MODEL_CONTEXT_WINDOW;

/** Response timeout is a whole number of minutes, from 1 to 60. */
export const ResponseTimeoutMinutesSchema = z.number().int().min(1).max(60);

export function parseModelMaxImagesPerPrompt(
  value: string,
  supportsImages = true,
): number | undefined {
  if (!supportsImages) return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 1000 ? parsed : undefined;
}

export function parseModelMaxTokens(value: string): number | undefined {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_MODEL_MAX_TOKENS
    ? parsed
    : undefined;
}

export function parseModelContextWindow(value: string): number | undefined {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_MODEL_CONTEXT_WINDOW
    ? parsed
    : undefined;
}

/**
 * JS null/undefined stringifies to the literals "null" / "undefined". Those
 * are not catalog ids; treat them (and blank values) as unset.
 */
export function usableModelId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "null" || trimmed === "undefined") return null;
  return trimmed;
}

/** Connection-declared capabilities; omission means unknown, not a provider default. */
export const CacheCapabilitiesSchema = z.object({
  retentionMs: z.number().int().positive().max(2147483647).optional(),
  minimumTokens: z.number().int().nonnegative().max(2147483647).optional(),
  scope: z.enum(["account", "connection"]),
  /** Send a stable, opaque session ID on compatible model requests. */
  sessionAffinity: z.boolean().optional(),
  retentionMode: z.enum(["none", "short", "long"]).optional(),
  inputCostPerMillion: z.number().nonnegative().optional(),
  readCostPerMillion: z.number().nonnegative().optional(),
  writeCostPerMillion: z.number().nonnegative().optional(),
});
export type CacheCapabilities = z.infer<typeof CacheCapabilitiesSchema>;

export const ModelContextLimitsSchema = z.object({
  cacheCapabilities: CacheCapabilitiesSchema.optional(),
  contextWindow: z.number().int().min(1).max(MAX_MODEL_CONTEXT_WINDOW).optional(),
});
export type ModelContextLimits = z.infer<typeof ModelContextLimitsSchema>;

/** A completion limit must leave capacity for at least one input token. */
export function modelOutputLeavesInputRoom(
  maxTokens: number | null | undefined,
  contextWindow: number | undefined,
): boolean {
  return typeof maxTokens !== "number" || contextWindow === undefined || maxTokens < contextWindow;
}

/** Wire protocols for compatible model connections, in the order shown in settings. */
export const MODEL_API_PROTOCOLS = [
  { key: "chat-completions", title: "Chat Completions" },
  { key: "responses", title: "Responses" },
  { key: "anthropic-messages", title: "Anthropic Messages" },
] as const;

export const ModelApiProtocolSchema = z.enum(MODEL_API_PROTOCOLS.map(({ key }) => key));
export type ModelApiProtocol = z.infer<typeof ModelApiProtocolSchema>;

/**
 * One model's own settings on a connection. Omitted fields follow the model card. Image input
 * and thinking apply only where the catalog cannot tell, since its answer is authoritative.
 * `thinkingLevel` is the effort a thinking model runs at when no chat, bot or role picks one.
 */
export const ModelSettingsSchema = z
  .object({
    /** Compatible connections only. Omit to follow the connection protocol. */
    apiProtocol: ModelApiProtocolSchema.optional(),
    contextWindow: z.number().int().min(1).max(MAX_MODEL_CONTEXT_WINDOW).optional(),
    maxTokens: z.number().int().min(1).max(MAX_MODEL_MAX_TOKENS).optional(),
    images: z.boolean().optional(),
    maxImagesPerPrompt: z.number().int().min(1).max(1000).optional(),
    reasoning: z.boolean().optional(),
    thinkingLevel: ThinkingLevelSchema.optional(),
    /** Overrides the connection's response timeout for this model. */
    responseTimeoutMinutes: ResponseTimeoutMinutesSchema.optional(),
  })
  .refine((value) => modelOutputLeavesInputRoom(value.maxTokens, value.contextWindow), {
    message: "Maximum output tokens must leave room for input",
    path: ["maxTokens"],
  });
export type ModelSettings = z.infer<typeof ModelSettingsSchema>;

/**
 * A model's own settings over what it does by default. A limit of its own drops the default
 * limits when the two would not fit together.
 */
export function withModelDefaults(
  defaults: ModelSettings | undefined,
  settings: ModelSettings,
): ModelSettings {
  const merged = { ...defaults, ...settings };
  if (modelOutputLeavesInputRoom(merged.maxTokens, merged.contextWindow)) return merged;
  const { maxTokens: _maxTokens, contextWindow: _contextWindow, ...capabilities } = defaults ?? {};
  return { ...capabilities, ...settings };
}

/** How many models on one connection may keep their own settings. */
export const MAX_MODEL_SETTINGS_PER_CONNECTION = 200;

export const ModelSettingsSaveSchema = z.object({
  credentialId: Id,
  modelId: z.string().trim().min(1).max(512),
  settings: ModelSettingsSchema,
});
export type ModelSettingsSave = z.infer<typeof ModelSettingsSaveSchema>;

export const ModelTestResultSchema = z.enum([
  "tool",
  "reply",
  "auth",
  "rejected",
  "incomplete",
  "unreachable",
  "timeout",
]);
export type ModelTestResult = z.infer<typeof ModelTestResultSchema>;

export const ModelCredentialSchema = z.object({
  preserveModelOrder: z.boolean().optional(),
  /** Computed space preference order; credentials themselves remain newest first. */
  preferenceRank: z.number().int().nonnegative().optional(),
  /** The saved routing preference when modelId shows the Space main model instead. */
  preferenceModelId: z.string().nullable().optional(),
  /** The connection's own effort when the picker shows the Space main model's effort. */
  preferenceThinkingLevel: ThinkingLevelSchema.nullable().optional(),
  /** Space pin shown in the picker but absent from the server's enabled list. */
  displayOnlyModelId: z.string().optional(),
  ...ModelContextLimitsSchema.shape,
  id: Id,
  provider: z.string(),
  label: z.string(),
  hasKey: z.boolean(),
  isDefault: z.boolean(),
  headerNames: z.array(z.string()).optional(),
  baseUrl: z.string().optional(),
  /** The hosted service at `baseUrl`, when it is one the catalog offers by name. */
  endpointName: z.string().optional(),
  apiProtocol: ModelApiProtocolSchema.optional(),
  accountId: z.string().optional(),
  gatewayId: z.string().optional(),
  projectId: z.string().optional(),
  region: z.string().optional(),
  /** Requests only reach endpoints that keep no prompts or replies. Absent means off. */
  zeroDataRetention: z.boolean().optional(),
  /** Send the Daybreak access program on eligible ChatGPT models. Absent means off. */
  daybreak: z.boolean().optional(),
  /** This ChatGPT connection's live account catalog offers optional Daybreak mode. */
  daybreakControl: z.literal(true).optional(),
  modelId: z.string().optional(),
  reasoning: z.boolean().optional(),
  thinkingLevel: ThinkingLevelSchema.nullable().optional(),
  maxTokens: z.number().int().min(1).max(MAX_MODEL_MAX_TOKENS).optional(),
  /** The connection's own timeout; models may override it. */
  responseTimeoutMinutes: ResponseTimeoutMinutesSchema.optional(),
  supportsImages: z.boolean().optional(),
  maxImagesPerPrompt: z.number().int().min(1).max(1000).optional(),
  thinkingLevels: z.array(ThinkingLevelSchema).optional(),
  /** Openai-compatible only; always contains `modelId` when set. */
  enabledModelIds: z.array(z.string()).optional(),
  modelLabels: z.record(z.string(), z.string()).optional(),
  /** Original names only where the connection picker added an ID to distinguish models. */
  originalModelNames: z.record(z.string(), z.string()).optional(),
  /** The connection's enabled models that accept images, where it declares them per model. */
  visionModelIds: z.array(z.string()).optional(),
  /** Settings saved for individual models on this connection. */
  modelSettings: z.record(z.string(), ModelSettingsSchema).optional(),
  /** What each compatible model does where its own settings say nothing. */
  modelDefaults: z.record(z.string(), ModelSettingsSchema).optional(),
  /** Thinking levels reported by a CLI or compatible endpoint for each model. */
  modelThinkingLevels: z.record(z.string(), z.array(ThinkingLevelSchema)).optional(),
  /** Models whose Messages efforts differ from the standard thinking budgets. */
  messagesThinkingLevels: z.record(z.string(), z.array(ThinkingLevelSchema)).optional(),
  /** Stored secret kind. Absent when the secret could not be read. */
  authKind: z.enum(["api_key", "oauth", "openai_compatible", "cli"]).optional(),
  /**
   * The subscription sign-in was rejected. The stored tokens are gone and the
   * owner has to sign in again. Model choices on this connection are kept.
   */
  reconnectRequired: z.boolean().optional(),
  /**
   * ISO timestamp when an expiring subscription sign-in will end, present only
   * during the pre-expiry warning window while the connection is still usable.
   */
  signInExpiresAt: z.string().datetime().optional(),
});
export type ModelCredential = z.infer<typeof ModelCredentialSchema>;

export const MAX_MODEL_BACKUPS = 10;
export const ModelBackupChoiceSchema = z.object({
  provider: z.string().trim().min(1).max(128),
  modelId: z.string().trim().min(1).max(512),
});
export type ModelBackupChoice = z.infer<typeof ModelBackupChoiceSchema>;
/** At most MAX_MODEL_BACKUPS choices, each model once. */
export function modelChoiceListSchema<T extends z.ZodType<ModelBackupChoice>>(choice: T) {
  return z
    .array(choice)
    .max(MAX_MODEL_BACKUPS)
    .superRefine((choices, ctx) => {
      const seen = new Set<string>();
      for (const [index, choice] of choices.entries()) {
        // The same model may run on two connections, so a pinned connection is part of it.
        const credentialId = (choice as { credentialId?: string | null }).credentialId ?? null;
        const creditOfferingId =
          (choice as { creditOfferingId?: string | null }).creditOfferingId ?? null;
        const key = JSON.stringify([
          choice.provider,
          choice.modelId,
          credentialId,
          creditOfferingId,
        ]);
        if (seen.has(key)) {
          ctx.addIssue({
            code: "custom",
            message: "Backup models must be unique",
            path: [index],
          });
        }
        seen.add(key);
      }
    });
}
export const OPENAI_COMPATIBLE_PROVIDER_ID = "openai-compatible";
export const OPENAI_COMPATIBLE_PROVIDER_NAME = "OpenAI-compatible";

export const MAX_ENABLED_MODEL_IDS = 500;

/** An existing connection's id, null for a new one, or omitted for the provider's newest. */
export const ModelConnectionTargetSchema = Id.nullable().optional();

/** Maximum number of affected bots and routines shown in a disconnect confirmation. */
export const MAX_MODEL_DISCONNECT_NAMES = 3;
/** What disconnecting one connection takes with it. */
export const ModelDisconnectPreviewSchema = z.object({
  /** It runs the main model, in the account's models or a Space's own. */
  mainModel: z.boolean(),
  /** It serves another choice: a backup, or another purpose's model. */
  otherChoice: z.boolean(),
  /** Names of the member's bots and active routines pinned to the provider, only on its last connection. */
  usedBy: z.array(z.string()).max(MAX_MODEL_DISCONNECT_NAMES),
  /** Total number of those provider pins, whether or not the preview can name them. */
  usedByTotal: z.number().int().nonnegative(),
});
export type ModelDisconnectPreview = z.infer<typeof ModelDisconnectPreviewSchema>;

export const MAX_MODEL_CONNECTION_LABEL = 80;
export const ModelConnectionLabelSchema = z.string().trim().min(1).max(MAX_MODEL_CONNECTION_LABEL);

/** Ids a provider needs besides its key to route requests, like an account. */
export const ModelRoutingFieldSchema = z.enum(["accountId", "gatewayId", "projectId", "region"]);
export type ModelRoutingField = z.infer<typeof ModelRoutingFieldSchema>;

/** Routing ids are substituted into a URL path, so only a single path segment is accepted. */
const MODEL_ROUTING_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const MODEL_ROUTING_ID_MESSAGE =
  "Use only letters, numbers, dashes, and underscores, up to 64 characters.";

export function modelRoutingId(value: string | null | undefined): string | undefined {
  const id = value?.trim() ?? "";
  return MODEL_ROUTING_ID.test(id) ? id : undefined;
}

/** Every routing id the provider needs is filled in and valid. */
export function modelRoutingReady(
  fields: readonly ModelRoutingField[] | undefined,
  values: Partial<Record<ModelRoutingField, string>>,
): boolean {
  return (fields ?? []).every((field) => modelRoutingId(values[field]) !== undefined);
}

/** An existing key-only connection may keep its original route until a project is supplied. */
function modelRoutingFieldsForSave(
  fields: readonly ModelRoutingField[] | undefined,
  values: Partial<Record<ModelRoutingField, string>>,
  existing?: Pick<ModelCredential, "projectId" | "region">,
): readonly ModelRoutingField[] | undefined {
  if (
    fields?.includes("projectId") &&
    existing &&
    !existing.projectId &&
    !existing.region &&
    !values.projectId?.trim() &&
    (!values.region?.trim() || values.region.trim() === "global")
  )
    return fields.filter((field) => field !== "projectId" && field !== "region");
  return fields;
}

/** Serialize the same routing fields that the form requires, including legacy edits. */
export function modelRoutingInput(
  fields: readonly ModelRoutingField[] | undefined,
  values: Partial<Record<ModelRoutingField, string>>,
  existing?: Pick<ModelCredential, "projectId" | "region">,
): Partial<Record<ModelRoutingField, string>> {
  return Object.fromEntries(
    (modelRoutingFieldsForSave(fields, values, existing) ?? []).map((field) => [
      field,
      (values[field] ?? "").trim(),
    ]),
  );
}

export function modelRoutingDirty(
  values: Partial<Record<ModelRoutingField, string>>,
  existing?: Partial<Record<ModelRoutingField, string>>,
): boolean {
  return (
    (["accountId", "gatewayId", "projectId"] as const).some(
      (field) => (values[field]?.trim() ?? "") !== (existing?.[field] ?? ""),
    ) ||
    Boolean(
      values.projectId?.trim() && (values.region?.trim() ?? "") !== (existing?.region ?? "global"),
    )
  );
}

/** What a connection form shows and requires for the routing ids a catalog entry names. */
export function modelRoutingForm(
  fields: readonly ModelRoutingField[] | undefined,
  values: Partial<Record<ModelRoutingField, string>>,
  existing?: Pick<ModelCredential, "projectId" | "region">,
): { needsRouting: boolean; needsGateway: boolean; needsProject: boolean; routingReady: boolean } {
  return {
    needsRouting: Boolean(fields?.length),
    needsGateway: Boolean(fields?.includes("gatewayId")),
    needsProject: Boolean(fields?.includes("projectId")),
    routingReady: modelRoutingReady(modelRoutingFieldsForSave(fields, values, existing), values),
  };
}

export const ModelConnectInputSchema = z
  .object({
    ...ModelContextLimitsSchema.shape,
    provider: z.string(),
    /** True when connecting a personal host-local CLI provider (no API key or stored OAuth token). */
    cli: z.literal(true).optional(),
    apiKey: z.string().optional(),
    accountId: z.string().optional(),
    gatewayId: z.string().optional(),
    projectId: z.string().optional(),
    region: z.string().optional(),
    /** Omitted keeps the saved choice; false turns it off. */
    zeroDataRetention: z.boolean().optional(),
    /** Omitted keeps the saved choice; false turns it off. */
    daybreak: z.boolean().optional(),
    headers: ModelHeadersSchema.optional(),
    baseUrl: z.string().optional(),
    apiProtocol: ModelApiProtocolSchema.optional(),
    label: z.string().optional(),
    /**
     * The connection this save updates; null adds another connection for the provider.
     * Older apps omit it and update the provider's newest connection.
     */
    credentialId: ModelConnectionTargetSchema,
    modelId: z.string().optional(),
    reasoning: z.boolean().optional(),
    thinkingLevel: ThinkingLevelSchema.nullable().optional(),
    /** False keeps the current main model; omitted means true. */
    makeDefault: z.boolean().optional(),
    /** Where makeDefault sets the main model; omitted means whichever applies in the Space. */
    scope: SettingsScopeSchema.optional(),
    maxTokens: z.number().int().min(1).max(MAX_MODEL_MAX_TOKENS).nullable().optional(),
    supportsImages: z.boolean().optional(),
    maxImagesPerPrompt: z.number().int().min(1).max(1000).nullable().optional(),
    enabledModelIds: z
      .array(z.string().trim().min(1).max(512))
      .max(MAX_ENABLED_MODEL_IDS)
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (!modelOutputLeavesInputRoom(value.maxTokens, value.contextWindow)) {
      ctx.addIssue({
        code: "custom",
        message: "Maximum output tokens must leave room for input",
        path: ["maxTokens"],
      });
    }
    // Whether the provider needs an id is the provider's call; a blank one is left to it.
    for (const field of ModelRoutingFieldSchema.options) {
      const id = value[field];
      if (id?.trim() && !modelRoutingId(id)) {
        ctx.addIssue({ code: "custom", message: MODEL_ROUTING_ID_MESSAGE, path: [field] });
      }
    }
    if (value.provider === OPENAI_COMPATIBLE_PROVIDER_ID) {
      if (!value.baseUrl?.trim()) {
        ctx.addIssue({
          code: "custom",
          message: "Base URL is required for OpenAI-compatible models",
          path: ["baseUrl"],
        });
      }
      if (!value.modelId?.trim()) {
        ctx.addIssue({
          code: "custom",
          message: "Model id is required for OpenAI-compatible models",
          path: ["modelId"],
        });
      }
      return;
    }
    if (value.cli === true) {
      if (value.apiKey?.trim()) {
        ctx.addIssue({
          code: "custom",
          message: "CLI connections use the CLI's own sign-in, not an API key",
          path: ["apiKey"],
        });
      }
      return;
    }
    const apiKey = value.apiKey?.trim() ?? "";
    if (apiKey.length > 0 && apiKey.length < 8) {
      ctx.addIssue({
        code: "custom",
        message: "API key must contain at least 8 characters",
        path: ["apiKey"],
      });
    }
    // An existing connection saves its other settings without a new key.
    if (!apiKey && value.maxTokens === undefined && !value.credentialId) {
      ctx.addIssue({
        code: "custom",
        message: "API key must contain at least 8 characters",
        path: ["apiKey"],
      });
    }
  });
export type ModelConnectInput = z.infer<typeof ModelConnectInputSchema>;

export const ORGANIZATION_MODEL_API_KEY_MIN_LENGTH = 8;

export const OrganizationModelConnectInputSchema = ModelConnectInputSchema.safeExtend({
  apiKey: z.string().trim().min(ORGANIZATION_MODEL_API_KEY_MIN_LENGTH),
  modelId: z.string().trim().min(1).max(512),
  label: ModelConnectionLabelSchema,
  credentialId: z.never().optional(),
});

export type OrganizationModelConnectInput = z.input<typeof OrganizationModelConnectInputSchema>;

export function organizationModelProviders<
  T extends { id: string; baseUrl?: string; auth?: string },
>(providers: readonly T[]): T[] {
  return providers.filter((provider) => !provider.baseUrl && provider.auth !== "cli");
}

export const ModelOAuthSignInModeSchema = z.enum(["device-code", "auth-url"]);
export type ModelOAuthSignInMode = z.infer<typeof ModelOAuthSignInModeSchema>;

const ModelOAuthBeginBaseSchema = z.object({
  loginId: z.string(),
  provider: z.string(),
  verificationUri: z
    .string()
    .url()
    .refine((value) => value.startsWith("https://"), "Expected an HTTPS authorization URL"),
  expiresInSeconds: z.number().int().positive(),
});

export const ModelOAuthBeginSchema = z.discriminatedUnion("mode", [
  ModelOAuthBeginBaseSchema.extend({
    mode: z.literal("device-code"),
    userCode: z.string().min(1),
  }),
  ModelOAuthBeginBaseSchema.extend({ mode: z.literal("auth-url") }),
]);
export type ModelOAuthBegin = z.infer<typeof ModelOAuthBeginSchema>;

/** A hosted OpenAI-compatible service offered by name. It always needs a key. */
export const CompatibleEndpointPresetSchema = z.object({
  /** Stable id a deployment allowlist addresses this preset by. */
  id: z.string().optional(),
  name: z.string(),
  baseUrl: z.string(),
  /** The model list can be loaded before the connection has a key. */
  publicModels: z.boolean().optional(),
  /** The protocol a new connection to this service starts on. */
  apiProtocol: ModelApiProtocolSchema.optional(),
  /** Routes models across multiple upstream makers (e.g. Concentrate AI). */
  modelRouter: z.literal(true).optional(),
});
export type CompatibleEndpointPreset = z.infer<typeof CompatibleEndpointPresetSchema>;

export const ModelCatalogEntrySchema = z.object({
  /** Omitted by older servers and ordinary chat connections. */
  protocol: z.enum(["chat", "decisions"]).optional(),
  /** Preselected for a new connection when there is no saved model choice. */
  recommended: z.boolean().optional(),
  /** The provider's connections that can run it, when not all of them can. */
  credentialIds: z.array(z.string()).optional(),
  /** Available through the deployment without a personal credential. */
  managed: z.boolean().optional(),
  creditOfferingId: Id.optional(),
  /** The included model's name, which the deployment may set apart from the catalog's. */
  offeringLabel: z.string().optional(),
  provider: z.string(),
  providerName: z.string().optional(),
  /** What a signed-in connection is called, by the plan people pay for. */
  subscriptionName: z.string().optional(),
  subscriptionNameId: z.string().optional(),
  id: z.string(),
  label: z.string(),
  billing: z.string(),
  auth: z.enum(["api-key", "oauth", "both", "cli"]).optional(),
  oauthLabel: z.string().optional(),
  authHint: z.string().optional(),
  /** How the provider's keys start, for an empty key field. */
  keyPlaceholder: z.string().optional(),
  subscription: z.boolean().optional(),
  signIn: ModelOAuthSignInModeSchema.optional(),
  /** A setting the provider makes the user turn on before its sign-in can work; shown before the sign-in starts. */
  signInSetup: z
    .object({ label: z.string(), url: z.string().url(), note: z.string().optional() })
    .optional(),
  /** Terminal command the user runs to sign in to a local CLI provider. */
  cliSetup: z.object({ signInCommand: z.string() }).optional(),
  reasoning: z.boolean().optional(),
  thinkingLevels: z.array(ThinkingLevelSchema).optional(),
  /** Uncustomized capabilities for forms on other connections of the same provider. */
  defaultCapabilities: z
    .object({
      images: z.boolean().optional(),
      reasoning: z.boolean().optional(),
      thinkingLevels: z.array(ThinkingLevelSchema).optional(),
    })
    .optional(),
  /** The model reads images. Left out where a connection setting decides it. */
  images: z.boolean().optional(),
  /** The model card's context window and output ceiling, where the catalog has one. */
  contextWindow: z.number().int().min(1).optional(),
  maxTokens: z.number().int().min(1).optional(),
  /** Catalog stand-in so a provider appears before the user enters a real model id. */
  placeholder: z.boolean().optional(),
  /** Models share one pinned HTTPS models-list URL that can be probed. */
  catalogProbe: z.boolean().optional(),
  /** Ids the provider needs besides a key; a connection cannot save without them. */
  routingFields: z.array(ModelRoutingFieldSchema).optional(),
  /** A connection can limit requests to endpoints that keep no prompts or replies. */
  dataRetentionControl: z.literal(true).optional(),
  /** Hosted services this connection type offers by name. */
  endpointPresets: z.array(CompatibleEndpointPresetSchema).optional(),
  /** Listed by the provider's live models list but not in the bundled catalog. */
  live: z.literal(true).optional(),
});
export type ModelCatalogEntry = z.infer<typeof ModelCatalogEntrySchema>;
