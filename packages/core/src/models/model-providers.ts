import type {
  Bot,
  MeetingAction,
  ModelApiProtocol,
  ModelCatalogEntry,
  ModelSettings,
  SpacePolicy,
  SpacePolicyView,
} from "@rakazo/contracts";
import {
  canonicalPiProviderId,
  compatibleModelLabel,
  distinctConnectionNames,
  MEETING_ACTIONS,
  modelConnectionNames,
  normalizeOpenAiCompatibleBaseUrl,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  selectCompatibleModelCredential,
  visibleModelLabel,
  withConnectionName,
} from "@rakazo/contracts";
import { listSearch } from "../primitives/list-search.js";

/** Bots that pick their own model ignore the space default and its changes. */
export function botsWithOwnModel<T extends Pick<Bot, "modelProvider" | "modelId">>(
  bots: readonly T[],
): T[] {
  return bots.filter((bot) => Boolean(bot.modelProvider && bot.modelId));
}

/** Effort choices an OpenAI-compatible endpoint stores when reasoning is enabled. */
export const COMPATIBLE_THINKING_LEVELS = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

/**
 * Effort choices by wire protocol. Anthropic Messages maps every level to a
 * budget, and pi-ai's budgets top out at the "high" level, so the two levels
 * above it are not offered for that protocol.
 */
export function compatibleThinkingLevels(
  apiProtocol: ModelApiProtocol | undefined,
): readonly (typeof COMPATIBLE_THINKING_LEVELS)[number][] {
  return apiProtocol === "anthropic-messages"
    ? COMPATIBLE_THINKING_LEVELS.filter((level) => level !== "xhigh" && level !== "max")
    : COMPATIBLE_THINKING_LEVELS;
}

const THINKING_LEVELS = ["off", ...COMPATIBLE_THINKING_LEVELS] as const;

/**
 * Map a staged effort onto the levels a model actually supports.
 * An exact match is kept. Otherwise the nearest supported effort is used
 * (higher first, then lower). Models that cannot think, and the "off" level,
 * reset to null so the runtime default applies.
 * `supported === undefined` means the model is outside the catalog: a concrete
 * level is kept because there is no allowance list to clamp against.
 */
export function clampCatalogThinkingLevel(
  level: string | null | undefined,
  supported: readonly string[] | undefined,
): string | null {
  if (!level || level === "off") return null;
  if (supported === undefined) return level;
  const available = supported.filter((entry) => entry !== "off");
  if (available.length === 0) return null;
  if (available.includes(level)) return level;
  const requestedIndex = THINKING_LEVELS.indexOf(level as (typeof THINKING_LEVELS)[number]);
  if (requestedIndex === -1) return null;
  for (let index = requestedIndex; index < THINKING_LEVELS.length; index++) {
    const candidate = THINKING_LEVELS[index];
    if (candidate && candidate !== "off" && available.includes(candidate)) return candidate;
  }
  for (let index = requestedIndex - 1; index >= 0; index--) {
    const candidate = THINKING_LEVELS[index];
    if (candidate && candidate !== "off" && available.includes(candidate)) return candidate;
  }
  return null;
}

export const POPULAR_MODEL_PROVIDER_IDS = [
  "openai-codex",
  "anthropic",
  "openai",
  "openrouter",
  "google",
] as const;

/** A provider whose catalog entry offers both sign-in and a key appears once per way to connect. */
export type ModelProviderAuth = "sign-in" | "key";

/** Top providers shown first during onboarding across web, desktop, and mobile. */
export const MAIN_MODEL_PROVIDER_OPTIONS: ReadonlyArray<{
  provider: string;
  auth?: ModelProviderAuth;
  /** Explicit API label when shown beside a subscription option for the same vendor. */
  apiLabel?: string;
}> = [
  { provider: "openai-codex" },
  { provider: "anthropic", auth: "sign-in" },
  { provider: "openai", apiLabel: "OpenAI API" },
  { provider: "anthropic", auth: "key", apiLabel: "Anthropic API" },
  { provider: "openrouter" },
  { provider: "google" },
];

const DEFAULT_PROVIDER_COUNT = POPULAR_MODEL_PROVIDER_IDS.length;
const POPULAR_MODEL_PROVIDER_IDS_LIST: readonly string[] = POPULAR_MODEL_PROVIDER_IDS;

/** Popular providers in curated order, then the rest by name. */
export function popularModelProvidersFirst<T>(
  items: readonly T[],
  providerId: (item: T) => string,
  name: (item: T) => string,
): T[] {
  const rank = (item: T) => {
    const index = POPULAR_MODEL_PROVIDER_IDS_LIST.indexOf(providerId(item));
    return index === -1 ? DEFAULT_PROVIDER_COUNT : index;
  };
  return [...items].sort(
    (a, b) =>
      rank(a) - rank(b) || name(a).localeCompare(name(b), undefined, { sensitivity: "base" }),
  );
}

/**
 * Model to preselect when a provider row is opened: the saved/preferred id
 * when that provider carries it, otherwise its recommended model, then its
 * first catalog entry.
 *
 * Aggregator providers prefix ids with the upstream vendor ("openai/gpt-6-luna"
 * on OpenRouter) while first-party providers expose the same model unprefixed
 * ("gpt-6-luna" on OpenAI Codex), so the preferred id's basename is tried after
 * the exact id. This is only a preselection — the user still confirms the pick.
 */
export function pickCatalogModelId(
  catalog: readonly { provider: string; id: string; recommended?: boolean }[],
  provider: string,
  preferredId?: string | null,
): string {
  const entries = catalog.filter(
    (entry) => canonicalPiProviderId(entry.provider) === canonicalPiProviderId(provider),
  );
  if (preferredId) {
    if (entries.some((entry) => entry.id === preferredId)) return preferredId;
    const basename = preferredId.split("/").at(-1);
    if (basename && basename !== preferredId) {
      const shared = entries.find((entry) => entry.id === basename);
      if (shared) return shared.id;
    }
  }
  return entries.find((entry) => entry.recommended)?.id ?? entries[0]?.id ?? "";
}

/**
 * Display forms the DeepSeek API rejects. The selectable id stays the API model
 * id (`deepseek-flash`, `deepseek-v4-pro`); the catalog label can stay human-readable.
 */
const DEEPSEEK_DISPLAY_MODEL_IDS: Record<string, string> = {
  deepseekv41flash: "deepseek-flash",
  deepseekv4pro: "deepseek-v4-pro",
};

export type ConnectedModelChoice = {
  /** The one connection this row runs on, when its provider has several. */
  credentialId?: string;
  preserveModelOrder?: boolean;
  key: string;
  provider: string;
  modelId: string;
  label: string;
  providerLabel?: string;
  modelLabel?: string;
  /** The catalog says whether the model reads images; unknown for free-form ids. */
  images?: boolean;
};

type CatalogModelRef = {
  managed?: boolean;
  provider: string;
  id: string;
  label: string;
  providerName?: string;
  subscriptionName?: string;
  auth?: ModelCatalogEntry["auth"];
  placeholder?: boolean;
  images?: boolean;
  /** The connections that serve the model, when not every connection of its provider does. */
  credentialIds?: readonly string[];
};

type CredentialModelRef = {
  preserveModelOrder?: boolean;
  id?: string;
  authKind?: string;
  provider: string;
  label: string;
  modelId?: string | null;
  enabledModelIds?: readonly string[] | null;
  modelLabels?: Readonly<Record<string, string>>;
  modelSettings?: Readonly<Record<string, ModelSettings>>;
  /** The enabled compatible models that read images, as the server runs them. */
  visionModelIds?: readonly string[];
  isDefault?: boolean;
  preferenceRank?: number;
  preferenceModelId?: string | null;
  displayOnlyModelId?: string;
};

function modelToken(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

/** API id for a known DeepSeek display label, when it differs from `modelId`. */
function canonicalApiModelId(provider: string, modelId: string): string | undefined {
  if (provider !== "deepseek") return undefined;
  const canonical = DEEPSEEK_DISPLAY_MODEL_IDS[modelToken(modelId)];
  if (!canonical || canonical === modelId) return undefined;
  return canonical;
}

/**
 * A model's picker key; with `credentialId`, the model on that one connection. The connection
 * rides with the provider, which never holds "@", so any model id stays whole.
 */
export function modelOptionKey(
  provider: string,
  modelId: string,
  credentialId?: string | null,
): string {
  const connection = credentialId ? `@${credentialId}` : "";
  return `${canonicalPiProviderId(provider)}${connection}::${modelId}`;
}

export function parseModelOptionKey(
  key: string,
): { provider: string; modelId: string; credentialId?: string } | null {
  const separator = key.indexOf("::");
  if (separator <= 0) return null;
  const [provider = "", credentialId] = key.slice(0, separator).split("@");
  return {
    provider: canonicalPiProviderId(provider),
    modelId: key.slice(separator + 2),
    ...(credentialId ? { credentialId } : {}),
  };
}

/**
 * Model id safe to submit. Catalog ids pass through. A display label such as
 * "DeepSeek-V4.1-Flash" resolves to the API id the catalog actually calls.
 * An id the catalog does not know stays unchanged so a custom model still works.
 */
export function resolveSelectableModelId(
  catalog: readonly CatalogModelRef[],
  provider: string,
  modelId: string,
): string {
  const trimmed = modelId.trim();
  if (!trimmed) return "";
  const canonical = canonicalApiModelId(provider, trimmed);
  if (canonical) return canonical;
  const entries = catalog.filter(
    (entry) =>
      canonicalPiProviderId(entry.provider) === canonicalPiProviderId(provider) &&
      !entry.placeholder,
  );
  if (entries.some((entry) => entry.id === trimmed)) return trimmed;
  const token = modelToken(trimmed);
  const byId = entries.filter((entry) => modelToken(entry.id) === token);
  if (byId.length === 1 && byId[0]) return byId[0].id;
  const byLabel = entries.filter(
    (entry) => modelToken(entry.label) === token && modelToken(entry.id) !== token,
  );
  if (byLabel.length === 1 && byLabel[0]) return byLabel[0].id;
  return trimmed;
}

export { compatibleModelLabel };

export function compatibleModelSearchText(
  labels: Readonly<Record<string, string>> | undefined,
  id: string,
) {
  const label = compatibleModelLabel(labels, id);
  return [id, label, visibleModelLabel(label)];
}

function freeFormChoice(credential: CredentialModelRef, modelId: string): ConnectedModelChoice {
  const modelLabel = compatibleModelLabel(credential.modelLabels, modelId);
  return {
    preserveModelOrder: credential.preserveModelOrder,
    key: modelOptionKey(credential.provider, modelId),
    provider: credential.provider,
    modelId,
    label: withConnectionName(modelLabel, credential.label),
    providerLabel: credential.label,
    modelLabel,
  };
}

function catalogChoices(
  providerModels: readonly CatalogModelRef[],
  preserveModelOrder?: boolean,
): ConnectedModelChoice[] {
  return providerModels.map((entry) => {
    const modelId = resolveSelectableModelId(providerModels, entry.provider, entry.id);
    return {
      ...(preserveModelOrder ? { preserveModelOrder: true } : {}),
      key: modelOptionKey(entry.provider, modelId),
      provider: entry.provider,
      modelId,
      label: withConnectionName(entry.label, entry.providerName ?? entry.provider),
      providerLabel: entry.providerName ?? entry.provider,
      modelLabel: entry.label,
      images: entry.images,
    };
  });
}

/** The connected credential that runs `modelId`: an enabled id or the connection default. */
export function credentialForModel<C extends CredentialModelRef>(
  credentials: readonly C[],
  provider: string | null | undefined,
  modelId: string | null | undefined,
): C | undefined {
  if (!provider || !modelId) return undefined;
  const candidates = credentials.filter((credential) => credential.provider === provider);
  const preferences = [...candidates].sort(
    (left, right) =>
      Number(Boolean(right.isDefault)) - Number(Boolean(left.isDefault)) ||
      (left.preferenceRank ?? Infinity) - (right.preferenceRank ?? Infinity),
  );
  const matching = preferences.filter((credential) => credential.modelId === modelId);
  const preferred =
    preferences.find(
      (credential) =>
        credential.isDefault || credential.preferenceRank !== undefined || credential.modelId,
    ) ?? candidates[0];
  const selected = matching.find((credential) => credential.isDefault) ?? matching[0] ?? preferred;
  if (provider !== "openai-compatible")
    return (
      matching[0] ?? candidates.find((credential) => credential.enabledModelIds?.includes(modelId))
    );
  if (!selected) return undefined;
  const refs = candidates.map((credential) => ({
    credential,
    defaultModel: credential.modelId,
    enabledModelIds: credential.enabledModelIds,
  }));
  return selectCompatibleModelCredential(
    refs.find((ref) => ref.credential === selected)!,
    refs,
    modelId,
  )?.credential;
}

/**
 * The connection a model row runs on, in the order runs choose it: its pinned connection, else
 * one whose saved model is this one, else the most preferred connection for its provider (falling
 * back to an OpenAI-compatible connection that enables the model when the preferred one does not).
 */
export function connectionForModelChoice<C extends CredentialModelRef>(
  credentials: readonly C[],
  choice: {
    provider: string;
    modelId: string;
    credentialId?: string | null;
    creditOfferingId?: string | null;
  },
): C | undefined {
  if (choice.creditOfferingId) return undefined;
  if (choice.credentialId) return credentials.find((entry) => entry.id === choice.credentialId);
  return automaticRoutes(
    credentials,
    canonicalPiProviderId(choice.provider),
    choice.modelId,
  )(choice.modelId);
}

// Build the picker index once. A single lookup need not materialize the whole catalog.
function automaticRoutes<C extends CredentialModelRef>(
  credentials: readonly C[],
  providerId: string,
  onlyId?: string,
) {
  const provider = credentials.filter(
    (entry) => canonicalPiProviderId(entry.provider) === providerId,
  );
  const ranked = [...provider].sort(
    (left, right) => (left.preferenceRank ?? Infinity) - (right.preferenceRank ?? Infinity),
  );
  const compatible = providerId === OPENAI_COMPATIBLE_PROVIDER_ID;
  // Older responses mark the preferred server only by isDefault. Explicit null means
  // the displayed Space main is not a personal preference.
  const legacy =
    compatible &&
    ranked[0]?.preferenceRank === undefined &&
    provider.some(
      (entry) => entry.isDefault && entry.modelId && entry.preferenceModelId === undefined,
    );
  const preferred = legacy ? ranked.find((entry) => entry.isDefault) : ranked[0];
  const routes = new Map<string, C>();
  // When a legacy default has an explicit list, a missing ID falls back to
  // its original saved preference, then the first connection.
  const legacyList = legacy && preferred?.enabledModelIds !== undefined;
  const fallback = legacyList ? provider[0] : preferred;
  const savedFallbacks = new Map<string, C>();
  if (legacyList) {
    for (const entry of provider) {
      const id = entry.preferenceModelId;
      if (id && !savedFallbacks.has(id)) savedFallbacks.set(id, entry);
    }
  }
  for (const entry of compatible ? provider : []) {
    for (const id of entry.enabledModelIds ?? []) {
      if (entry.displayOnlyModelId === id || (onlyId !== undefined && id !== onlyId)) continue;
      if (entry === preferred || !routes.has(id)) routes.set(id, entry);
    }
  }
  // A saved model preference beats enabled membership. Write highest priority last.
  if (legacy) ranked.sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)));
  for (const entry of ranked.reverse()) {
    const id =
      legacy || entry.preferenceModelId === undefined ? entry.modelId : entry.preferenceModelId;
    if (id != null) routes.set(id, entry);
  }

  return (id: string) =>
    routes.get(id) ??
    savedFallbacks.get(id) ??
    (fallback?.displayOnlyModelId === id ? undefined : fallback);
}

/**
 * Models a connected provider can run. Catalog entries submit their API ids.
 * A saved display label expands to those ids instead of becoming the only choice.
 * A custom id that is not a catalog label stays a single free-form option.
 * A connection with enabled ids offers one free-form option per id.
 */
export function connectedModelChoices(
  credentials: readonly CredentialModelRef[],
  catalog: readonly CatalogModelRef[],
  options: {
    /** Bots can pin a specific connection when a provider has several. */
    byConnection?: boolean;
    /** Saved pins add picker rows without changing automatic routing. */
    legacyModels?: ReadonlyMap<string, string[]>;
    /** Routine pins require a connection even when the deployment offers the model. */
    connectedOnly?: boolean;
  } = {},
): ConnectedModelChoice[] {
  const choices: ConnectedModelChoice[] = [];
  const seen = new Set<string>();
  const modelsByProvider = new Map<string, CatalogModelRef[]>();
  for (const entry of catalog) {
    if (entry.placeholder) continue;
    const provider = canonicalPiProviderId(entry.provider);
    const models = modelsByProvider.get(provider) ?? [];
    models.push(entry);
    modelsByProvider.set(provider, models);
  }
  const connectionCount = new Map<string, number>();
  for (const credential of credentials) {
    const provider = canonicalPiProviderId(credential.provider);
    connectionCount.set(provider, (connectionCount.get(provider) ?? 0) + 1);
  }
  // Several connections of one provider each list their models, so a pick names the connection.
  const ownRows = (credential: CredentialModelRef) =>
    options.byConnection === true &&
    Boolean(credential.id) &&
    (connectionCount.get(canonicalPiProviderId(credential.provider)) ?? 0) > 1;
  // Give duplicate server names distinct headings before search and release grouping.
  const names = distinctConnectionNames(
    credentials.flatMap((connection) =>
      connection.id && connection.provider === OPENAI_COMPATIBLE_PROVIDER_ID
        ? [[connection.id, connection.label] as const]
        : [],
    ),
  );
  const namedCredentials = credentials.map((original) => {
    const label = original.id && names.get(original.id);
    return label && label !== original.label ? { ...original, label } : original;
  });
  for (const credential of namedCredentials) {
    const allProviderModels =
      modelsByProvider.get(canonicalPiProviderId(credential.provider)) ?? [];
    const providerModels = allProviderModels.filter(
      (entry) =>
        !ownRows(credential) ||
        !entry.credentialIds ||
        entry.credentialIds.includes(credential.id!),
    );
    const raw = credential.modelId?.trim() ?? "";
    const resolved = raw
      ? resolveSelectableModelId(allProviderModels, credential.provider, raw)
      : "";
    // A catalog model another connection serves is not this connection's own free-form model.
    const resolvedInCatalog = allProviderModels.some(
      (entry) => resolveSelectableModelId(allProviderModels, entry.provider, entry.id) === resolved,
    );
    const enabled = (
      credential.enabledModelIds ??
      options.legacyModels?.get(credential.id ?? "") ??
      []
    )
      .map((id) => id.trim())
      .filter(Boolean);
    let next: ConnectedModelChoice[] =
      enabled.length > 0
        ? enabled.map((id) => {
            const known = providerModels.find((entry) => entry.id === id)?.images;
            const own = credential.modelSettings?.[id]?.images;
            const served = credential.visionModelIds?.includes(id);
            return {
              ...freeFormChoice(credential, id),
              images:
                credential.provider === OPENAI_COMPATIBLE_PROVIDER_ID
                  ? (served ?? own ?? known)
                  : (known ?? own),
            };
          })
        : raw && !resolvedInCatalog
          ? [freeFormChoice(credential, resolved || raw)]
          : catalogChoices(providerModels, credential.preserveModelOrder);
    if (credential.displayOnlyModelId)
      next = next.filter((row) => row.modelId !== credential.displayOnlyModelId);
    choices.push(
      ...(ownRows(credential)
        ? next.map((choice) => ({
            ...choice,
            credentialId: credential.id!,
            key: modelOptionKey(choice.provider, choice.modelId, credential.id),
          }))
        : next),
    );
  }
  const unique = (choice: ConnectedModelChoice) => {
    if (seen.has(choice.key)) return false;
    seen.add(choice.key);
    return true;
  };
  const rows = choices.filter(unique);
  const compatibleCounts = new Map<string, number>();
  for (const row of rows) {
    if (row.provider === OPENAI_COMPATIBLE_PROVIDER_ID && row.credentialId)
      compatibleCounts.set(row.modelId, (compatibleCounts.get(row.modelId) ?? 0) + 1);
  }
  const compatibleRoute =
    (connectionCount.get(OPENAI_COMPATIBLE_PROVIDER_ID) ?? 0) > 1
      ? automaticRoutes(namedCredentials, OPENAI_COMPATIBLE_PROVIDER_ID)
      : undefined;
  const connected = rows.map((choice) => {
    if (choice.provider === OPENAI_COMPATIBLE_PROVIDER_ID && compatibleRoute) {
      if (choice.credentialId) {
        // Only pin when the user must distinguish servers. Automatic routes retain backups.
        if (compatibleCounts.get(choice.modelId) !== 1) return choice;
        const { provider, modelId } = choice;
        if (compatibleRoute(modelId)?.id !== choice.credentialId) return choice;
        return { ...choice, credentialId: undefined, key: modelOptionKey(provider, modelId) };
      }
      const serving = compatibleRoute(choice.modelId);
      if (serving)
        return {
          ...choice,
          ...freeFormChoice(serving, choice.modelId),
          images:
            serving.visionModelIds?.includes(choice.modelId) ??
            serving.modelSettings?.[choice.modelId]?.images ??
            choice.images,
        };
    }
    const models = modelsByProvider.get(canonicalPiProviderId(choice.provider)) ?? [];
    const exact = models.find((entry) => entry.id === choice.modelId);
    const entry = exact ?? models[0];
    if (!entry || (!entry.subscriptionName && !choice.credentialId)) return choice;
    const serving = connectionForModelChoice(credentials, choice);
    const { connectionName: providerLabel } = modelConnectionNames(entry, serving, credentials);
    return {
      ...choice,
      providerLabel,
      label: withConnectionName(choice.modelLabel ?? choice.modelId, providerLabel),
    };
  });
  if (!options.connectedOnly) {
    connected.push(
      ...catalogChoices(catalog.filter((entry) => entry.managed && !entry.placeholder)).filter(
        unique,
      ),
    );
  }
  // Reserve actual catalog headings before filtering so a search never renumbers a server.
  const fixed: string[] = [];
  const custom = new Map<string, string>();
  for (const choice of connected) {
    const { heading } = modelHeading(choice);
    if (!heading) continue;
    if (choice.provider === OPENAI_COMPATIBLE_PROVIDER_ID) custom.set(heading, heading);
    else fixed.push(heading);
  }
  if (!custom.size || !fixed.length) return connected;
  const headings = distinctConnectionNames([...custom], fixed);
  return connected.map((choice) => {
    if (choice.provider !== OPENAI_COMPATIBLE_PROVIDER_ID || !choice.providerLabel) return choice;
    const providerLabel = headings.get(choice.providerLabel);
    if (!providerLabel || providerLabel === choice.providerLabel) return choice;
    return {
      ...choice,
      providerLabel,
      label: withConnectionName(choice.modelLabel ?? choice.modelId, providerLabel),
    };
  });
}

/**
 * The models a Space's owner can run every bot on: those the deployment serves for any member, so
 * no member's run needs a connection of their own. Locking starts on the owner's default if listed.
 */
export function spaceModelChoices(
  catalog: readonly CatalogModelRef[],
  lockedKey: string,
  preferred: { provider?: string | null; modelId?: string | null } | undefined,
) {
  const choices = chatModelChoices(connectedModelChoices([], catalog), lockedKey);
  const preferredKey =
    preferred?.provider && preferred.modelId
      ? modelOptionKey(preferred.provider, preferred.modelId)
      : null;
  const first = choices.find((choice) => choice.key === preferredKey) ?? choices[0];
  return {
    choices,
    first:
      first?.provider && first.modelId
        ? { provider: first.provider, modelId: first.modelId }
        : null,
  };
}

/**
 * What a Space's Policies settings show its owner, or null while they stay hidden: until someone
 * else belongs to the Space or a limit is set. Each change returns the whole policy to save.
 */
export function spacePolicySettings(
  view: SpacePolicyView | null | undefined,
  memberCount: number,
  catalog: readonly CatalogModelRef[],
  preferred: { provider?: string | null; modelId?: string | null } | undefined,
) {
  if (!view?.canEdit) return null;
  const policy: SpacePolicy = {
    model: view.model,
    membersCreateBots: view.membersCreateBots,
    allowedTools: view.allowedTools,
    meetingActions: view.meetingActions,
  };
  if (!policy.model && policy.membersCreateBots && !policy.allowedTools && memberCount < 2)
    return null;
  const modelKey = policy.model ? modelOptionKey(policy.model.provider, policy.model.modelId) : "";
  const { choices, first } = spaceModelChoices(catalog, modelKey, preferred);
  const allowed = policy.allowedTools ?? [];
  const tools = view.tools ?? [];
  return {
    policy,
    modelKey,
    modelChoices: choices,
    firstModel: first,
    tools,
    toolAllowed: (key: string) => allowed.includes(key),
    change: (patch: Partial<SpacePolicy>): SpacePolicy => ({ ...policy, ...patch }),
    // Limiting starts from what is connected now, so nothing in use stops at once.
    limitTools: (on: boolean): SpacePolicy => ({
      ...policy,
      allowedTools: on ? tools.map((tool) => tool.key) : null,
    }),
    allowTool: (key: string, on: boolean): SpacePolicy => ({
      ...policy,
      allowedTools: on
        ? allowed.includes(key)
          ? allowed
          : [...allowed, key]
        : allowed.filter((other) => other !== key),
    }),
  };
}

/**
 * What a Space's owner lets bots do when someone addresses them by voice in a meeting, or null
 * for anyone else. Each change returns the whole policy to save.
 */
export function meetingActionSettings(view: SpacePolicyView | null | undefined) {
  if (!view?.canEdit) return null;
  const policy: SpacePolicy = {
    model: view.model,
    membersCreateBots: view.membersCreateBots,
    allowedTools: view.allowedTools,
    meetingActions: view.meetingActions,
  };
  return {
    actions: MEETING_ACTIONS,
    allowed: (action: MeetingAction) => policy.meetingActions.includes(action),
    allow: (action: MeetingAction, on: boolean): SpacePolicy => ({
      ...policy,
      meetingActions: MEETING_ACTIONS.filter((other) =>
        other === action ? on : policy.meetingActions.includes(other),
      ),
    }),
  };
}

export type ChatModelChoice = {
  credentialId?: string;
  preserveModelOrder?: boolean;
  key: string;
  label: string;
  provider?: string;
  modelId?: string;
  providerLabel?: string;
  modelLabel?: string;
  title?: string;
  detail?: string;
  images?: boolean;
};

function modelHeading(choice: ChatModelChoice) {
  // The catalog has no vendor field. Its display convention is "Vendor: Model".
  const vendor =
    choice.provider === OPENAI_COMPATIBLE_PROVIDER_ID
      ? undefined
      : choice.modelLabel?.match(/^([^:]+): (.+)$/);
  const heading = choice.providerLabel
    ? vendor?.[1]
      ? withConnectionName(vendor[1], choice.providerLabel)
      : choice.providerLabel
    : undefined;
  return { heading, vendor };
}

/** Filter on full labels before shortening rows; saved/default choices stay first. */
export function groupModelChoices(choices: readonly ChatModelChoice[], query: string) {
  const sections: { key: string; heading?: string; data: ChatModelChoice[] }[] = [];
  for (const choice of filterModelChoices(choices, query)) {
    const { heading, vendor } = modelHeading(choice);
    const key = heading ? `provider:${heading}` : "ungrouped";
    let section = sections.find((entry) => entry.key === key);
    if (!section) {
      section = { key, heading, data: [] };
      if (heading) sections.push(section);
      else sections.unshift(section);
    }
    section.data.push({
      ...choice,
      title: choice.title ?? vendor?.[2] ?? choice.modelLabel ?? choice.label,
    });
  }
  for (const section of sections) {
    if (!section.heading) continue;
    const own = section.data.filter((c) => c.preserveModelOrder);
    const others = newestModelsFirst(
      section.data
        .filter((c) => !c.preserveModelOrder)
        .map((choice) => ({ id: choice.modelId ?? "", choice })),
    ).map((entry) => entry.choice);
    section.data = [...others, ...own];
  }
  return sections;
}

/**
 * Splits a section into the newest model of each family and the older ones behind it, keeping
 * the section's order. The selected model and a connection's own ordered models stay in view.
 */
export function latestModelChoices<C extends ChatModelChoice>(
  choices: readonly C[],
  selectedKey: string,
): { latest: C[]; older: C[] } {
  const releases = new Map(
    choices.map((choice) => [
      choice,
      choice.preserveModelOrder || !choice.modelId ? null : modelRelease(choice),
    ]),
  );
  const newest = new Map<string, { choice: C; release: ModelRelease }>();
  for (const [choice, release] of releases) {
    if (!release) continue;
    const current = newest.get(release.family);
    if (!current || compareReleases(release, current.release) > 0) {
      newest.set(release.family, { choice, release });
    }
  }
  const latest: C[] = [];
  const older: C[] = [];
  for (const [choice, release] of releases) {
    const shown =
      !release || newest.get(release.family)?.choice === choice || choice.key === selectedKey;
    (shown ? latest : older).push(choice);
  }
  return { latest, older };
}

/**
 * A picker's provider sections with each model's older versions held back, unless the section's
 * key is in `expanded`; `collapsed` says the section has more to show.
 */
export function collapseOlderModels<
  S extends { key: string; heading?: string; data: ChatModelChoice[] },
>(
  sections: readonly S[],
  selectedKey: string,
  expanded: ReadonlySet<string>,
): (S & { collapsed: boolean })[] {
  return sections.map((section) => {
    const { latest, older } = section.heading
      ? latestModelChoices(section.data, selectedKey)
      : { latest: section.data, older: [] };
    const collapsed = older.length > 0 && !expanded.has(section.key);
    return { ...section, data: collapsed ? latest : section.data, collapsed };
  });
}

type ModelRelease = { family: string; version: number[]; tagged: boolean; date: number[] };

/**
 * Reads a model id as its vendor path, words, sizes (`120b`, `0.5b`, `4o`), a version, a date and
 * a local tag:
 * `claude-sonnet-4-5-20250929` is family `claude-sonnet`, version 4.5, dated 20250929.
 */
function modelRelease(choice: ChatModelChoice): ModelRelease {
  const id = (choice.modelId ?? "").toLowerCase();
  // A vendor path (`anthropic/`) and a local tag (`:8b-instruct-q4_0`) name different models
  // rather than releases, so they stay whole in the family.
  const vendor = id.slice(0, id.lastIndexOf("/") + 1);
  const [name = "", tag] = id.slice(vendor.length).split(/:(.*)/s);
  const words: string[] = [];
  const version: number[] = [];
  const date: number[] = [];
  let tagged = false;
  const parts = name.match(/\d+(?:\.\d+)?[a-z][a-z\d]*|[a-z]+|\d+/g) ?? [];
  let wordAfterVersion = false;
  for (const [index, part] of parts.entries()) {
    if (!/^\d+$/.test(part)) {
      if (RELEASE_TAGS.has(part)) tagged = true;
      else words.push(part);
      if (version.length) wordAfterVersion = true;
    } else if (
      // A date: `20250929`, `1106`, `001`, or numbers after a word that follows the version. A
      // bare `0` is a version part, as in `2.0`.
      date.length ||
      part.length >= 4 ||
      /^0\d/.test(part) ||
      wordAfterVersion ||
      // A month before a closing year (`08-2024`), not a version before `2025-08-07`.
      (/^20\d\d$/.test(parts[index + 1] ?? "") && !/^\d+$/.test(parts[index + 2] ?? ""))
    ) {
      date.push(Number(part));
    } else version.push(Number(part));
  }
  return {
    family: `${choice.provider ?? ""}:${choice.providerLabel ?? ""}:${vendor}${words.join("-")}:${tag ?? ""}`,
    version,
    tagged,
    // A year leads, so `12-2023` sorts before `08-2024`.
    date: [...date.filter(isYear), ...date.filter((part) => !isYear(part))],
  };
}

function isYear(part: number): boolean {
  return part >= 1990 && part <= 2099;
}

/**
 * Higher versions first. Within one version a stable id beats a preview, and an undated id (which
 * follows the newest) beats snapshots.
 */
function compareReleases(left: ModelRelease, right: ModelRelease): number {
  return (
    compareNumbers(left.version, right.version) ||
    Number(right.tagged) - Number(left.tagged) ||
    Number(!left.date.length) - Number(!right.date.length) ||
    compareNumbers(left.date, right.date)
  );
}

function compareNumbers(left: readonly number[], right: readonly number[]): number {
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? -1) - (right[index] ?? -1);
    if (difference) return difference;
  }
  return 0;
}

const RELEASE_TAGS = new Set(["latest", "preview", "exp"]);
const MODEL_VERSION = /\d+(?:[.-]\d{1,2}(?![\da-z]))*/i;

/**
 * The version a model id starts with, such as `[6, 1]` for `gpt-6.1-sol` or `[4, 5]` for
 * `x-4-5`. A part followed by letters is a size or variant, as in `llama-3-8b`, not a version.
 */
function modelVersion(id: string): number[] {
  const match = MODEL_VERSION.exec(id);
  return match ? match[0].split(/[.-]/).map(Number) : [];
}

/** Models with a higher version in their id first; the catalog's order otherwise stays. */
export function newestModelsFirst<T extends { id: string }>(models: readonly T[]): T[] {
  const versions = new Map(models.map((model) => [model.id, modelVersion(model.id)]));
  return [...models].sort((left, right) => {
    const a = versions.get(left.id) ?? [];
    const b = versions.get(right.id) ?? [];
    for (let index = 0; index < Math.max(a.length, b.length); index++) {
      const difference = (b[index] ?? -1) - (a[index] ?? -1);
      if (difference) return difference;
    }
    return 0;
  });
}

/**
 * A chat's model picker: the model in use when no connection offers it any more (named by
 * `missing`, else its id), then every connected model.
 */
export function chatModelChoices(
  connected: readonly ConnectedModelChoice[],
  selectedKey: string,
  missing?: { label?: string; images?: boolean },
): ChatModelChoice[] {
  const choices: ChatModelChoice[] = [];
  if (selectedKey && !connected.some((option) => option.key === selectedKey)) {
    const saved = parseModelOptionKey(selectedKey);
    choices.push({
      key: selectedKey,
      label: missing?.label ?? saved?.modelId ?? selectedKey,
      provider: saved?.provider,
      modelId: saved?.modelId,
      ...(missing?.images === undefined ? {} : { images: missing.images }),
    });
  }
  return choices.concat(connected);
}

/**
 * Match a choice by label, model id, provider id, or (for a model that names its provider) the
 * provider's display name; a blank query keeps every choice. A choice without a provider only
 * uses providerLabel as a section heading, so that heading is not searched.
 */
export function filterModelChoices<C extends ChatModelChoice>(
  choices: readonly C[],
  query: string,
): readonly C[] {
  return listSearch(choices, query, { text: modelChoiceSearchText }).visible;
}

type SavedCompatibleModels = { baseUrl?: string; enabledModelIds?: readonly string[] };

/** The server's endpoint form; half-typed text that is not a URL yet compares as trimmed text. */
function comparableBaseUrl(baseUrl: string): string {
  try {
    return normalizeOpenAiCompatibleBaseUrl(baseUrl);
  } catch {
    return baseUrl.trim();
  }
}

/** The saved enabled ids, but only while the form still points at the saved endpoint. */
export function savedCompatibleModelIds(
  credential: SavedCompatibleModels | undefined,
  baseUrl: string,
): string[] {
  if (
    !credential?.enabledModelIds ||
    comparableBaseUrl(credential.baseUrl ?? "") !== comparableBaseUrl(baseUrl)
  ) {
    return [];
  }
  return [...credential.enabledModelIds];
}

/** One row per model the endpoint may run: saved ids, then local ticks, then probed ids. */
export function compatibleModelRows(
  savedIds: readonly string[],
  enabledIds: readonly string[],
  probedIds: readonly string[],
): string[] {
  return [...new Set([...savedIds, ...enabledIds, ...probedIds])];
}

export function toggleEnabledModelId(
  enabledIds: readonly string[],
  id: string,
  enabled: boolean,
): string[] {
  return enabled ? [...new Set([...enabledIds, id])] : enabledIds.filter((entry) => entry !== id);
}

/**
 * Whether "Use this model" may switch the default to `modelId`. The server
 * refuses ids outside a saved list; an unread list (undefined) is not checked.
 */
export function canUseCompatibleModelAsDefault(
  savedIds: readonly string[] | undefined,
  modelId: string,
): boolean {
  return savedIds === undefined || savedIds.includes(modelId);
}

// Keep pasted server text searchable alongside the whitespace shown by the picker.
export const modelCatalogSearchText = (entry: ModelCatalogEntry) => [
  entry.label,
  visibleModelLabel(entry.label),
  entry.id,
  entry.providerName ?? entry.provider,
];

export const modelChoiceSearchText = (choice: ChatModelChoice) => [
  choice.label,
  visibleModelLabel(choice.label),
  choice.modelId,
  choice.provider,
  choice.provider ? choice.providerLabel : undefined,
];
