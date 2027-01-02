import type {
  ModelApiProtocol,
  ModelCatalogEntry,
  ModelCredential,
  ModelSettings,
  ThinkingLevel,
} from "@rakazo/contracts";
import {
  canonicalPiProviderId,
  DEFAULT_MODEL_CONTEXT_WINDOW,
  DEFAULT_MODEL_MAX_TOKENS,
  DEFAULT_THINKING_LEVEL,
  modelOutputLeavesInputRoom,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  parseModelContextWindow,
  parseModelMaxImagesPerPrompt,
  parseModelMaxTokens,
  ResponseTimeoutMinutesSchema,
  ThinkingLevelSchema,
} from "@rakazo/contracts";
import {
  clampCatalogThinkingLevel,
  compatibleModelLabel,
  compatibleThinkingLevels,
  newestModelsFirst,
} from "./model-providers.js";

type SettingsCredential = Pick<
  ModelCredential,
  | "provider"
  | "apiProtocol"
  | "modelSettings"
  | "maxTokens"
  | "contextWindow"
  | "reasoning"
  | "visionModelIds"
  | "maxImagesPerPrompt"
  | "modelDefaults"
  | "modelThinkingLevels"
  | "messagesThinkingLevels"
>;
type SettingsEntry = Pick<ModelCatalogEntry, "live" | "contextWindow" | "maxTokens">;

/** What a model settings form edits, as the strings and toggles its fields hold. */
export type ModelSettingsFields = {
  apiProtocol?: ModelApiProtocol;
  contextWindow: string;
  maxTokens: string;
  /** Empty follows the level above; otherwise whole minutes from 1 to 60. */
  responseTimeoutMinutes: string;
  images: boolean;
  maxImagesPerPrompt: string;
  /** "off" when the model does not think. */
  thinkingLevel: ThinkingLevel;
};

/** A field whose number is out of range; each app words the message. */
export type ModelSettingsInvalidField =
  | "contextWindow"
  | "maxTokens"
  | "outputRoom"
  | "maxImagesPerPrompt"
  | "responseTimeoutMinutes";

const RESPONSE_TIMEOUT_CHOICES = [1, 3, 5, 10, 20, 30, 60] as const;

/** Response timeout choices for a picker, keeping a saved value outside the usual ones. */
export function responseTimeoutChoices(current?: number | null): number[] {
  const parsed = ResponseTimeoutMinutesSchema.safeParse(current);
  if (!parsed.success || RESPONSE_TIMEOUT_CHOICES.some((value) => value === parsed.data)) {
    return [...RESPONSE_TIMEOUT_CHOICES];
  }
  return [...RESPONSE_TIMEOUT_CHOICES, parsed.data].sort((left, right) => left - right);
}

/**
 * Image input and thinking can be set only where the catalog cannot describe the model: an
 * OpenAI-compatible model, or one a provider lists that the catalog does not know.
 */
export function modelCapabilitiesConfigurable(
  provider: string,
  entry: Pick<ModelCatalogEntry, "live"> | undefined,
): boolean {
  return provider === OPENAI_COMPATIBLE_PROVIDER_ID || !entry || entry.live === true;
}

/** The catalog's entry for a model, matching provider aliases the way runs do. */
export function catalogEntryFor<T extends Pick<ModelCatalogEntry, "provider" | "id">>(
  catalog: readonly T[],
  provider: string,
  modelId: string,
): T | undefined {
  return catalog.find(
    (entry) =>
      canonicalPiProviderId(entry.provider) === canonicalPiProviderId(provider) &&
      entry.id === modelId,
  );
}

/** Whether a model on this connection has settings of its own, not just its card's. */
export function modelHasOwnSettings(
  credential: Pick<ModelCredential, "modelSettings">,
  modelId: string,
): boolean {
  return Object.keys(credential.modelSettings?.[modelId] ?? {}).length > 0;
}

/** One model a connection runs, with the settings saved for it. */
export type ConnectionModel = { id: string; label: string; settings?: ModelSettings };

type ListedCredential = Pick<
  ModelCredential,
  | "id"
  | "provider"
  | "authKind"
  | "modelId"
  | "enabledModelIds"
  | "modelLabels"
  | "modelSettings"
  | "maxTokens"
  | "contextWindow"
>;
type ListedEntry = Pick<
  ModelCatalogEntry,
  "provider" | "id" | "label" | "placeholder" | "credentialIds" | "live"
>;

/** Every model a connection can run: a compatible or CLI connection's enabled ones, else its catalog's. */
function servedModels(credential: ListedCredential, catalog: readonly ListedEntry[]) {
  return credential.provider === OPENAI_COMPATIBLE_PROVIDER_ID || credential.authKind === "cli"
    ? (credential.enabledModelIds ?? (credential.modelId ? [credential.modelId] : [])).map(
        (id) => ({ id, label: compatibleModelLabel(credential.modelLabels, id), entry: undefined }),
      )
    : catalog
        .filter(
          (entry) =>
            canonicalPiProviderId(entry.provider) === canonicalPiProviderId(credential.provider) &&
            !entry.placeholder &&
            (!entry.credentialIds || entry.credentialIds.includes(credential.id)),
        )
        .map((entry) => ({ id: entry.id, label: entry.label, entry }));
}

/** Whether the connection can still run the model, whether or not it has settings to show. */
export function connectionServesModel(
  credential: ListedCredential,
  catalog: readonly ListedEntry[],
  modelId: string,
): boolean {
  return servedModels(credential, catalog).some((model) => model.id === modelId);
}

/**
 * Every model a connection serves, with the settings saved for it.
 * Models with their own settings come first, then a catalog's newest first.
 */
export function connectionModels(
  credential: ListedCredential,
  catalog: readonly ListedEntry[],
): ConnectionModel[] {
  const models = servedModels(credential, catalog).map(({ id, label }) => ({
    id,
    label,
    ...(modelHasOwnSettings(credential, id) ? { settings: credential.modelSettings?.[id] } : {}),
  }));
  const ordered =
    credential.provider === OPENAI_COMPATIBLE_PROVIDER_ID ? models : newestModelsFirst(models);
  return [
    ...ordered.filter((model) => model.settings),
    ...ordered.filter((model) => !model.settings),
  ];
}

/**
 * The values a model runs with when its fields are left empty. `runs` is what the server says a
 * compatible model runs with (`modelDefaults`).
 */
export function modelSettingsDefaults(
  provider: string,
  entry: SettingsEntry | undefined,
  runs?: ModelSettings,
): { contextWindow?: number; maxTokens?: number } {
  if (provider === OPENAI_COMPATIBLE_PROVIDER_ID)
    return {
      contextWindow: runs?.contextWindow ?? DEFAULT_MODEL_CONTEXT_WINDOW,
      maxTokens: runs?.maxTokens ?? DEFAULT_MODEL_MAX_TOKENS,
    };
  return { contextWindow: entry?.contextWindow, maxTokens: entry?.maxTokens };
}

function ownModelThinkingLevels(
  credential: Pick<ModelCredential, "modelThinkingLevels"> | undefined,
  modelId: string | null | undefined,
): ThinkingLevel[] | undefined {
  if (!credential?.modelThinkingLevels || !modelId) return undefined;
  if (!Object.hasOwn(credential.modelThinkingLevels, modelId)) return undefined;
  return credential.modelThinkingLevels[modelId];
}

/**
 * The settings a model on this connection runs with: its own, else the values that were saved
 * for the whole connection before models had their own. Image input and thinking fall back to
 * what the model does by default; limits stay empty so a form saves only the ones someone set,
 * and so does a response timeout the model takes from its connection.
 */
export function credentialModelSettings(
  credential: SettingsCredential,
  modelId: string,
): ModelSettings {
  const saved = savedModelSettings(credential, modelId);
  const runs = credential.modelDefaults?.[modelId];
  const probedReasoning =
    runs?.reasoning === undefined && (ownModelThinkingLevels(credential, modelId)?.length ?? 0) > 0
      ? true
      : undefined;
  return {
    ...(runs?.images !== undefined ? { images: runs.images } : {}),
    ...(runs?.reasoning !== undefined
      ? { reasoning: runs.reasoning }
      : probedReasoning !== undefined
        ? { reasoning: probedReasoning }
        : {}),
    ...saved,
  };
}

function savedModelSettings(credential: SettingsCredential, modelId: string): ModelSettings {
  const own = credential.modelSettings?.[modelId];
  if (own) return own;
  const compatible = credential.provider === OPENAI_COMPATIBLE_PROVIDER_ID;
  return {
    ...(credential.maxTokens !== undefined ? { maxTokens: credential.maxTokens } : {}),
    ...(credential.contextWindow !== undefined ? { contextWindow: credential.contextWindow } : {}),
    ...(compatible && credential.reasoning ? { reasoning: true } : {}),
    ...(compatible && credential.visionModelIds?.includes(modelId) ? { images: true } : {}),
    ...(compatible && credential.maxImagesPerPrompt !== undefined
      ? { maxImagesPerPrompt: credential.maxImagesPerPrompt }
      : {}),
  };
}

/**
 * The efforts a model offers. An OpenAI-compatible model offers its endpoint's once its own
 * settings say it thinks; any other model offers the catalog's.
 */
export function modelThinkingLevels(
  credential: SettingsCredential | undefined,
  entry: Pick<ModelCatalogEntry, "thinkingLevels" | "defaultCapabilities"> | undefined,
  modelId: string | null | undefined,
): ThinkingLevel[] {
  if (credential?.provider === OPENAI_COMPATIBLE_PROVIDER_ID && modelId) {
    const settings = credentialModelSettings(credential, modelId);
    return settings.reasoning ? compatibleLevels(credential, modelId, settings) : [];
  }
  if (credential && modelId && entry?.defaultCapabilities) {
    const reasoning =
      credentialModelSettings(credential, modelId).reasoning ?? entry.defaultCapabilities.reasoning;
    return reasoning ? (entry.defaultCapabilities.thinkingLevels ?? []) : ["off"];
  }
  const probedLevels = ownModelThinkingLevels(credential, modelId);
  return probedLevels?.length ? [...probedLevels] : (entry?.thinkingLevels ?? []);
}

function compatibleLevels(
  credential: Partial<SettingsCredential>,
  modelId: string,
  settings: Pick<ModelSettings, "apiProtocol"> | undefined,
): ThinkingLevel[] {
  const protocol = settings?.apiProtocol ?? credential.apiProtocol;
  const reported =
    protocol === "anthropic-messages"
      ? credential.messagesThinkingLevels?.[modelId]
      : ownModelThinkingLevels(credential, modelId);
  return Array.isArray(reported) && reported.length
    ? [...reported]
    : [...compatibleThinkingLevels(protocol)];
}

/**
 * The levels a model's settings may pick for it to think at, "off" first: the ones a listed model
 * borrows from the catalog, else the ones its live entry or CLI offers, else its endpoint's.
 */
export function modelSettingsThinkingLevels(
  credential: Partial<SettingsCredential>,
  entry: Pick<ModelCatalogEntry, "defaultCapabilities" | "thinkingLevels"> | undefined,
  modelId?: string,
  settings: Pick<ModelSettings, "apiProtocol"> | undefined = modelId
    ? credential.modelSettings?.[modelId]
    : undefined,
): ThinkingLevel[] {
  const levels =
    credential.provider === OPENAI_COMPATIBLE_PROVIDER_ID && modelId
      ? compatibleLevels(credential, modelId, settings)
      : ((entry?.defaultCapabilities
          ? entry.defaultCapabilities.thinkingLevels
          : (ownModelThinkingLevels(credential, modelId) ?? entry?.thinkingLevels)) ??
        compatibleThinkingLevels(credential.apiProtocol));
  return ["off", ...levels.filter((level) => level !== "off")];
}

/**
 * The level a model runs at when no chat, bot or role picks one, before the runtime's default:
 * its own, else the one its connection keeps for the connection's own model. Unknown stored
 * levels are ignored.
 */
export function savedThinkingLevel(
  own: ThinkingLevel | undefined,
  connection: { modelId?: string | null; thinkingLevel?: string | null } | undefined,
  modelId: string | null | undefined,
): ThinkingLevel | null {
  if (own) return own;
  if (!modelId || connection?.modelId !== modelId) return null;
  return ThinkingLevelSchema.safeParse(connection.thinkingLevel).data ?? null;
}

/**
 * The level a model thinks at when no chat, bot or role picks one, moved to the nearest of
 * `levels` when given, as the runtime does.
 */
export function modelDefaultThinkingLevel(
  credential: (SettingsCredential & Pick<ModelCredential, "modelId" | "thinkingLevel">) | undefined,
  modelId: string | null | undefined,
  levels?: readonly ThinkingLevel[],
): ThinkingLevel {
  const own = credential && modelId ? credentialModelSettings(credential, modelId) : undefined;
  const level =
    savedThinkingLevel(own?.thinkingLevel, credential, modelId) ?? DEFAULT_THINKING_LEVEL;
  return (clampCatalogThinkingLevel(level, levels) as ThinkingLevel | null) ?? level;
}

/**
 * The fields for a model's settings. Without its own answer for image input or thinking, a
 * field shows what the model already does, so saving a limit never changes either. `thinking`
 * is the level the model runs at and the levels its picker offers.
 */
export function modelSettingsFields(
  settings: ModelSettings,
  entry?: Pick<ModelCatalogEntry, "images" | "reasoning" | "defaultCapabilities">,
  thinking: { level: ThinkingLevel; levels?: readonly ThinkingLevel[] } = {
    level: DEFAULT_THINKING_LEVEL,
  },
): ModelSettingsFields {
  const reasoning = settings.reasoning ?? (entry?.defaultCapabilities ?? entry)?.reasoning ?? false;
  const level = clampCatalogThinkingLevel(
    settings.thinkingLevel ?? thinking.level,
    thinking.levels,
  );
  return {
    apiProtocol: settings.apiProtocol,
    contextWindow: settings.contextWindow !== undefined ? String(settings.contextWindow) : "",
    maxTokens: settings.maxTokens !== undefined ? String(settings.maxTokens) : "",
    responseTimeoutMinutes:
      settings.responseTimeoutMinutes !== undefined ? String(settings.responseTimeoutMinutes) : "",
    images: settings.images ?? (entry?.defaultCapabilities ?? entry)?.images ?? false,
    maxImagesPerPrompt:
      settings.maxImagesPerPrompt !== undefined ? String(settings.maxImagesPerPrompt) : "",
    thinkingLevel: reasoning && level ? (level as ThinkingLevel) : "off",
  };
}

/** Recalculate the choices while editing, before the new protocol is saved. */
export function modelSettingsForm(
  credential: ModelCredential,
  entry: ModelCatalogEntry | undefined,
  modelId: string,
  draft?: Partial<ModelSettingsFields>,
) {
  const own = credentialModelSettings(credential, modelId);
  // Manage model edits and tests the connection, independent of the Main role.
  const { preferenceModelId = credential.modelId, preferenceThinkingLevel } = credential;
  const connection =
    preferenceThinkingLevel === undefined
      ? credential
      : {
          ...credential,
          modelId: preferenceModelId ?? undefined,
          thinkingLevel: preferenceThinkingLevel,
        };
  const level = modelDefaultThinkingLevel(connection, modelId);
  const thinkingLevels = modelSettingsThinkingLevels(credential, entry, modelId, {
    apiProtocol: draft && "apiProtocol" in draft ? draft.apiProtocol : own.apiProtocol,
  });
  const saved = modelSettingsFields(own, entry, { level, levels: thinkingLevels });
  const fields = { ...saved, ...draft };
  if (draft?.thinkingLevel)
    fields.thinkingLevel = (clampCatalogThinkingLevel(draft.thinkingLevel, thinkingLevels) ??
      "off") as ThinkingLevel;
  const dirty = (Object.keys(fields) as (keyof ModelSettingsFields)[]).some(
    (key) => fields[key] !== saved[key],
  );
  // A different protocol can limit the displayed effort without changing the saved preference.
  const keepLevel = !draft?.thinkingLevel && fields.thinkingLevel !== "off" && own.thinkingLevel;
  const request = modelSettingsRequest({
    fields: keepLevel ? { ...fields, thinkingLevel: keepLevel } : fields,
    provider: credential.provider,
    entry,
    runs: credential.modelDefaults?.[modelId],
    followedThinkingLevel: own.thinkingLevel ? undefined : saved.thinkingLevel,
  });
  return { fields, thinkingLevels, dirty, request };
}

export type ModelSettingsRequest =
  | { status: "invalid"; field: ModelSettingsInvalidField }
  | { status: "ready"; settings: ModelSettings };

/**
 * The settings a form saves. Empty fields follow the model card. `followedThinkingLevel` is the
 * level the form opened at for a model without its own; saving it unchanged keeps the model
 * following its connection's level and the default.
 */
export function modelSettingsRequest(input: {
  fields: ModelSettingsFields;
  provider: string;
  entry: SettingsEntry | undefined;
  /** What the server says a compatible model runs with. */
  runs?: ModelSettings;
  followedThinkingLevel?: ThinkingLevel;
}): ModelSettingsRequest {
  const { fields, provider, entry, runs, followedThinkingLevel } = input;
  const settings: ModelSettings = {};
  if (provider === OPENAI_COMPATIBLE_PROVIDER_ID && fields.apiProtocol)
    settings.apiProtocol = fields.apiProtocol;
  if (fields.contextWindow.trim()) {
    const contextWindow = parseModelContextWindow(fields.contextWindow.trim());
    if (contextWindow === undefined) return { status: "invalid", field: "contextWindow" };
    settings.contextWindow = contextWindow;
  }
  if (fields.maxTokens.trim()) {
    const maxTokens = parseModelMaxTokens(fields.maxTokens.trim());
    if (maxTokens === undefined) return { status: "invalid", field: "maxTokens" };
    settings.maxTokens = maxTokens;
  }
  if (fields.responseTimeoutMinutes.trim()) {
    const responseTimeoutMinutes = ResponseTimeoutMinutesSchema.safeParse(
      Number(fields.responseTimeoutMinutes.trim()),
    );
    if (!responseTimeoutMinutes.success)
      return { status: "invalid", field: "responseTimeoutMinutes" };
    settings.responseTimeoutMinutes = responseTimeoutMinutes.data;
  }
  const defaults = modelSettingsDefaults(provider, entry, runs);
  if (
    (settings.maxTokens !== undefined || settings.contextWindow !== undefined) &&
    !modelOutputLeavesInputRoom(
      settings.maxTokens ?? defaults.maxTokens,
      settings.contextWindow ?? defaults.contextWindow,
    )
  )
    return { status: "invalid", field: "outputRoom" };
  if (modelCapabilitiesConfigurable(provider, entry)) {
    settings.images = fields.images;
    settings.reasoning = fields.thinkingLevel !== "off";
    if (settings.reasoning && fields.thinkingLevel !== followedThinkingLevel)
      settings.thinkingLevel = fields.thinkingLevel;
  }
  if (fields.images && fields.maxImagesPerPrompt.trim()) {
    const maxImagesPerPrompt = parseModelMaxImagesPerPrompt(fields.maxImagesPerPrompt.trim());
    if (maxImagesPerPrompt === undefined) return { status: "invalid", field: "maxImagesPerPrompt" };
    settings.maxImagesPerPrompt = maxImagesPerPrompt;
  }
  return { status: "ready", settings };
}
