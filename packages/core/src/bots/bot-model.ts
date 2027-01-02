import type {
  MessageBlock,
  ModelCatalogEntry,
  ModelCredential,
  ModelRoleChoice,
  ThinkingLevel,
  ThreadMessage,
} from "@rakazo/contracts";
import { modelRoleConnectionId, OPENAI_COMPATIBLE_PROVIDER_ID } from "@rakazo/contracts";
import { isDurableMessage } from "../messages/message-pages.js";
import { selectableMessageText } from "../messages/message-text.js";
import { modelMark } from "../models/model-marks.js";
import type { ChatModelChoice, ConnectedModelChoice } from "../models/model-providers.js";
import {
  chatModelChoices,
  connectedModelChoices,
  connectionForModelChoice,
  modelOptionKey,
  parseModelOptionKey,
  resolveSelectableModelId,
} from "../models/model-providers.js";
import { modelDefaultThinkingLevel, modelThinkingLevels } from "../models/model-settings-form.js";

/** The picker key of a bot's own model, with the connection it was pinned to; "" when it has none. */
export function botModelKey(bot: {
  modelProvider?: string | null;
  modelId?: string | null;
  modelCredentialId?: string | null;
}) {
  return bot.modelProvider && bot.modelId
    ? modelOptionKey(bot.modelProvider, bot.modelId, bot.modelCredentialId)
    : "";
}

/**
 * The bot's effective model key, falling back to the space default when the bot follows it.
 * Used to detect when a chat's model actually changed (independent of thinking level).
 */
export function effectiveBotModelKey(
  bot?: {
    modelProvider?: string | null;
    modelId?: string | null;
    modelCredentialId?: string | null;
  } | null,
  me?: {
    defaultProvider?: string | null;
    defaultModel?: string | null;
    defaultCredentialId?: string | null;
  } | null,
): string {
  const own = bot ? botModelKey(bot) : "";
  if (own) return own;
  if (me?.defaultProvider && me.defaultModel) {
    return modelOptionKey(me.defaultProvider, me.defaultModel, me.defaultCredentialId);
  }
  return "";
}

/**
 * The connection backing a bot's active model (its own choice, or the space default when it
 * follows it), or null when none matches.
 */
export function activeModelCredential<
  T extends Pick<ModelCredential, "id" | "provider" | "reconnectRequired">,
>({
  bot,
  me,
  credentials,
}: {
  bot?: { modelProvider?: string | null; modelCredentialId?: string | null } | null;
  me?: { defaultProvider?: string | null; defaultCredentialId?: string | null } | null;
  credentials?: readonly T[] | null;
}): T | null {
  if (!credentials?.length) return null;
  const credentialId = bot?.modelProvider ? bot.modelCredentialId : me?.defaultCredentialId;
  if (credentialId) {
    const direct = credentials.find((entry) => entry.id === credentialId);
    if (direct) return direct;
  }
  const provider = bot?.modelProvider ?? me?.defaultProvider ?? null;
  if (!provider) return null;
  return (
    credentials.find((entry) => entry.provider === provider && entry.reconnectRequired) ??
    credentials.find((entry) => entry.provider === provider) ??
    null
  );
}

export type ConnectableCliProvider = {
  provider: string;
  label: string;
  signInCommand?: string;
};

const CONNECT_CLI_KEY_PREFIX = "connect:";

/** Picker rows for unconnected local CLI providers, shared by web and mobile model lists. */
export function connectableCliChoices(
  providers: readonly ConnectableCliProvider[] | undefined,
): ChatModelChoice[] {
  return (providers ?? []).map((item) => ({
    key: `${CONNECT_CLI_KEY_PREFIX}${item.provider}`,
    label: item.label,
    provider: item.provider,
  }));
}

/** Extracts the provider id from a choice built by `connectableCliChoices`, or undefined. */
export function connectableCliProviderId(
  choice: Pick<ChatModelChoice, "key" | "provider">,
): string | undefined {
  if (!choice.key.startsWith(CONNECT_CLI_KEY_PREFIX)) return undefined;
  return choice.provider || choice.key.slice(CONNECT_CLI_KEY_PREFIX.length) || undefined;
}

type SpaceDefault = {
  defaultProvider: string | null;
  defaultModel: string | null;
  defaultCredentialId?: string | null;
};

/**
 * A bot's model as its pickers show it: the models it can switch to, its own model as the catalog
 * names it today (`modelKey` is "" while it follows the Space default), the model in effect
 * (`shownKey`), the short name a compact picker shows, and the thinking levels it offers.
 */
export function botModelState({
  credentials,
  catalog,
  me,
  modelKey,
  byConnection = true,
}: {
  credentials: readonly ModelCredential[];
  catalog: readonly ModelCatalogEntry[];
  me: SpaceDefault | null;
  modelKey: string;
  /** Routines save only a provider and model ID, so they cannot pin a connection. */
  byConnection?: boolean;
}) {
  const stored = modelKey ? parseModelOptionKey(modelKey) : null;
  const selectedModel = stored
    ? {
        provider: stored.provider,
        modelId: resolveSelectableModelId(catalog, stored.provider, stored.modelId),
        credentialId: stored.credentialId ?? null,
      }
    : null;
  // Legacy compatible servers have no enabled list. Their saved pins are still valid choices.
  const legacyModels = new Map<string, string[]>();
  for (const credential of credentials) {
    if (
      credential.provider !== OPENAI_COMPATIBLE_PROVIDER_ID ||
      credential.enabledModelIds !== undefined
    )
      continue;
    const ids = new Set<string>();
    if (
      selectedModel?.provider === credential.provider &&
      selectedModel.credentialId === credential.id
    )
      ids.add(selectedModel.modelId);
    if (
      me?.defaultProvider === credential.provider &&
      me.defaultCredentialId === credential.id &&
      me.defaultModel
    )
      ids.add(me.defaultModel);
    if (!ids.size) continue;
    if (credential.modelId) ids.add(credential.modelId);
    legacyModels.set(credential.id, [...ids]);
  }
  // A null connection identifies a non-personal default. Older servers omit the field.
  const sharedDefault =
    me?.defaultProvider === OPENAI_COMPATIBLE_PROVIDER_ID &&
    me.defaultCredentialId === null &&
    me.defaultModel
      ? modelOptionKey(me.defaultProvider, me.defaultModel)
      : undefined;
  const connected = connectedModelChoices(credentials, catalog, {
    byConnection,
    legacyModels,
    connectedOnly: !byConnection,
  });
  // Keep the plain key for following the Space, even with just one personal server.
  if (sharedDefault && byConnection) {
    const row = connected.find((choice) => choice.key === sharedDefault);
    if (row) {
      const personal = connectionForModelChoice(credentials, row);
      if (personal) {
        row.credentialId = personal.id;
        row.key = modelOptionKey(row.provider, row.modelId, personal.id);
      }
    }
  }
  // What the bot saved, which a pick is compared with, so choosing the row it shows on saves.
  const selectedModelKey = selectedModel
    ? modelOptionKey(selectedModel.provider, selectedModel.modelId, selectedModel.credentialId)
    : "";
  const selectedRowKey = selectedModel
    ? connectionRowKey(
        connected,
        credentials,
        selectedModel.provider,
        selectedModel.modelId,
        stored?.credentialId,
      )
    : "";
  const defaultEntry = me?.defaultModel
    ? catalogEntry(catalog, me.defaultProvider, me.defaultModel)
    : undefined;
  const defaultModelKey =
    sharedDefault ??
    (me?.defaultProvider && me.defaultModel
      ? connectionRowKey(
          connected,
          credentials,
          me.defaultProvider,
          resolveSelectableModelId(catalog, me.defaultProvider, me.defaultModel),
          byConnection ? (me.defaultCredentialId ?? undefined) : undefined,
        )
      : "");
  // The model in effect: the bot's, or the Space default's while it follows it.
  const shownKey = selectedRowKey || defaultModelKey;
  // The Space default's model is always listed, so a pinned bot can go back to following it.
  const choices = chatModelChoices(connected, defaultModelKey, {
    label: shortModelName(defaultEntry?.label),
    images: defaultEntry?.images,
  });
  if (!choices.some((choice) => choice.key === shownKey)) {
    const saved =
      selectedModel && catalogEntry(catalog, selectedModel.provider, selectedModel.modelId);
    choices.unshift(...chatModelChoices([], shownKey, { label: shortModelName(saved?.label) }));
  }
  const shown = choices.find((choice) => choice.key === shownKey);
  // Its maker's mark, and its own name without its connection or the product word the mark stands for.
  const selectedMark = modelMark(
    shown ?? {
      provider: me?.defaultProvider,
      modelId: me?.defaultModel,
      modelLabel: defaultEntry?.label,
    },
  );
  const fullName =
    shortModelName(shown?.modelLabel ?? shown?.label) ??
    (selectedModelKey ? undefined : (shortModelName(defaultEntry?.label) ?? me?.defaultModel)) ??
    undefined;
  const family = selectedMark?.family ? `${selectedMark.family} ` : undefined;
  const selectedName =
    shown?.provider === OPENAI_COMPATIBLE_PROVIDER_ID && shown.modelLabel
      ? shown.modelLabel
      : family && fullName?.startsWith(family) && fullName.length > family.length
        ? fullName.slice(family.length)
        : fullName;

  const provider = selectedModel?.provider ?? me?.defaultProvider ?? null;
  const modelId = selectedModel?.modelId ?? me?.defaultModel ?? null;
  const entry =
    provider && modelId
      ? catalog.find(
          (item) =>
            item.provider === provider &&
            resolveSelectableModelId(catalog, item.provider, item.id) === modelId,
        )
      : undefined;
  const pinned = shown?.credentialId ?? parseModelOptionKey(shownKey)?.credentialId;
  const credential =
    sharedDefault && !selectedModel
      ? undefined
      : pinned
        ? credentials.find((entry) => entry.id === pinned)
        : provider && modelId
          ? connectionForModelChoice(credentials, { provider, modelId })
          : undefined;
  const onLevels = modelThinkingLevels(credential, entry, modelId).filter(
    (level) => level !== "off",
  );
  const defaultThinkingLevel = modelDefaultThinkingLevel(credential, modelId, onLevels);
  // Off is listed only when it is the model's default, so the level in use can always be picked.
  const thinkingLevels: ThinkingLevel[] =
    onLevels.length && defaultThinkingLevel === "off" ? ["off", ...onLevels] : onLevels;

  const selectedRow = connected.find((choice) => choice.key === selectedRowKey);
  const pinnedRowKey =
    selectedModel?.credentialId &&
    selectedRow &&
    connectionForModelChoice(credentials, selectedRow)?.id === selectedModel.credentialId
      ? shownKey
      : "";

  const savedModelKey = (key: string) => (key === defaultModelKey ? "" : key);

  const connectableCliProviders: ConnectableCliProvider[] = [];
  const seenCliProviders = new Set<string>();
  for (const item of catalog) {
    if (item.auth !== "cli" || seenCliProviders.has(item.provider)) continue;
    if (credentials.some((cred) => cred.provider === item.provider)) continue;
    seenCliProviders.add(item.provider);
    connectableCliProviders.push({
      provider: item.provider,
      label: item.providerName ?? item.label,
      ...(item.cliSetup?.signInCommand ? { signInCommand: item.cliSetup.signInCommand } : {}),
    });
  }

  return {
    selectedModel,
    selectedModelKey,
    pinnedRowKey,
    shownKey,
    defaultEntry,
    choices,
    /** Local CLI providers the server offers that have not been connected yet. */
    connectableCliProviders,
    /** The model key to save for a pick: "" for the Space default's, so the bot keeps following it. */
    savedModelKey,
    /** Re-selecting an explicit pin is a no-op, even if its row is also the Space default. */
    pickedModelKey: (key: string) => {
      if (key === pinnedRowKey) return;
      // Keep automatic routing only when it already uses the picked connection.
      if (
        key === selectedRowKey &&
        key !== defaultModelKey &&
        selectedModel &&
        !selectedModel.credentialId &&
        selectedRow?.credentialId === connectionForModelChoice(credentials, selectedModel)?.id
      )
        return;
      const saved = savedModelKey(key);
      if (saved !== selectedModelKey) return saved;
    },
    /** No connected provider offers a model, so a picker should offer to connect one. */
    nothingConnected: connected.length === 0,
    selectedProvider: provider,
    selectedName,
    selectedMark,
    thinkingLevels,
    defaultThinkingLevel,
    /** The level to save for a pick: none for the model's default, so the bot keeps following it. */
    savedThinkingLevel: (level: ThinkingLevel) => (level === defaultThinkingLevel ? null : level),
  };
}

/** A selection is unchanged only when the picker row would keep the saved route. */
export function botModelSelection(
  connected: readonly ConnectedModelChoice[],
  credentials: readonly ModelCredential[],
  model: { provider: string; modelId: string; credentialId?: string } | null,
) {
  if (model?.provider !== OPENAI_COMPATIBLE_PROVIDER_ID) return model;
  const { provider, modelId, credentialId } = model;
  const key = connectionRowKey(connected, credentials, provider, modelId, credentialId);
  const row = parseModelOptionKey(key);
  const savedConnection = credentialId ?? connectionForModelChoice(credentials, model)?.id;
  if (row && connectionForModelChoice(credentials, row)?.id !== savedConnection) return model;
  return row;
}

/**
 * The row a saved model shows as. Where a provider lists a row per connection, a model saved
 * without one, or on a connection this member does not have, shows on the connection that
 * would run it.
 */
function connectionRowKey(
  connected: readonly ConnectedModelChoice[],
  credentials: readonly ModelCredential[],
  provider: string,
  modelId: string,
  credentialId?: string,
) {
  const pinned = modelOptionKey(provider, modelId, credentialId);
  if (connected.some((choice) => choice.key === pinned)) return pinned;
  // A display-only Space pin must stay distinct from another server offering the same ID.
  if (
    credentialId &&
    credentials.some((c) => c.id === credentialId && c.displayOnlyModelId === modelId)
  )
    return pinned;
  const plain = modelOptionKey(provider, modelId);
  if (connected.some((choice) => choice.key === plain)) return plain;
  const serving = connectionForModelChoice(credentials, { provider, modelId });
  const served = modelOptionKey(provider, modelId, serving?.id);
  if (connected.some((choice) => choice.key === served)) return served;
  // The connection that would run it does not list it, so show it on one that does.
  return (
    connected.find((choice) => choice.provider === provider && choice.modelId === modelId)?.key ??
    plain
  );
}

function catalogEntry(
  catalog: readonly ModelCatalogEntry[],
  provider: string | null | undefined,
  modelId: string,
) {
  if (!provider) return undefined;
  return catalog.find((entry) => entry.provider === provider && entry.id === modelId);
}

/** A catalog label without its "Vendor: " prefix, as the model lists title their rows. */
function shortModelName(label: string | undefined) {
  return label?.match(/^[^:]+: (.+)$/)?.[1] ?? label;
}

/**
 * The bot update for picking a model from a chat picker (`key` "" is the Space default): a new
 * model starts on its own default thinking level, as it does from the bot's settings.
 */
export function botModelPick(key: string) {
  const model = key ? parseModelOptionKey(key) : null;
  return {
    modelProvider: model?.provider ?? null,
    modelId: model?.modelId ?? null,
    modelCredentialId: model?.credentialId ?? null,
    thinkingLevel: null,
  };
}

type FallbackModelOffer = {
  /** Short model label for a one-click recovery button (includes connection when same model). */
  label: string;
  /** Picker key to pass to `botModelPick(...)` when switching the bot to this backup. */
  key: string;
};

/**
 * First configured main-role backup model that is currently selectable and differs from the bot's
 * active model, or null when no usable backup is available.
 */
export function fallbackModelOffer({
  backups,
  credentials,
  catalog,
  me,
  modelKey,
}: {
  backups: readonly ModelRoleChoice[];
  credentials: readonly ModelCredential[];
  catalog: readonly ModelCatalogEntry[];
  me: SpaceDefault | null;
  modelKey: string;
}): FallbackModelOffer | null {
  if (!backups.length) return null;
  const state = botModelState({ credentials, catalog, me, modelKey });
  const active = state.choices.find((choice) => choice.key === state.shownKey);
  const connected = connectedModelChoices(credentials, catalog, { byConnection: true });
  for (const backup of backups) {
    const resolvedId = resolveSelectableModelId(catalog, backup.provider, backup.modelId);
    const connectionId = modelRoleConnectionId(backup);
    if (backup.creditOfferingId) {
      const offering = catalog.find(
        (entry) =>
          entry.creditOfferingId === backup.creditOfferingId &&
          entry.provider === backup.provider &&
          resolveSelectableModelId(catalog, entry.provider, entry.id) === resolvedId,
      );
      if (!offering) continue;
      const creditKey = modelOptionKey(backup.provider, resolvedId, connectionId);
      if (creditKey === state.selectedModelKey || creditKey === state.shownKey) continue;
      const sameModel = active?.modelId !== undefined && resolvedId === active.modelId;
      const baseName = offering.offeringLabel ?? offering.label;
      const label = sameModel ? baseName : (shortModelName(baseName) ?? resolvedId);
      return { label, key: state.savedModelKey(creditKey) };
    }
    const rowKey = connectionRowKey(
      connected,
      credentials,
      backup.provider,
      resolvedId,
      connectionId,
    );
    if (rowKey === state.shownKey) continue;
    const choice = state.choices.find((item) => item.key === rowKey);
    if (!choice) continue;
    const sameModel = active?.modelId !== undefined && choice.modelId === active.modelId;
    const label = sameModel
      ? choice.label
      : (shortModelName(choice.modelLabel ?? choice.label) ?? choice.modelId ?? choice.label);
    return { label, key: state.savedModelKey(choice.key) };
  }
  return null;
}

const PROMPT_CACHE_WINDOW_MS: Record<string, number> = {
  deepseek: 60 * 60_000,
  "openai-codex": 30 * 60_000,
  openai: 10 * 60_000,
};
const DEFAULT_PROMPT_CACHE_WINDOW_MS = 5 * 60_000;
/** Minimum chat text (~10k tokens at ~4 chars/token) before a cache reset is worth noting. */
const PROMPT_CACHE_MIN_CHARS = 40_000;

/**
 * Latest bot reply timestamp worth warning about on a model switch, or null when the chat is still
 * too short (or has no user messages yet) for a prompt cache reset to matter.
 */
export function promptCacheReplyAt(
  snapshot:
    | {
        olderCursor?: number | null;
        messages?: readonly {
          id: string;
          role: ThreadMessage["role"];
          blocks?: readonly MessageBlock[];
          runId?: string | null;
          createdAt?: string | null;
        }[];
        latestTerminal?: { completedAt?: string | null };
      }
    | null
    | undefined,
): string | null {
  if (!snapshot) return null;
  const messages = snapshot.messages ?? [];
  const hasOlderHistory = snapshot.olderCursor != null;
  let lastReplyAt: string | null = null;
  let hasUserMessage = hasOlderHistory;
  let totalChars = 0;

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message || !isDurableMessage(message)) continue;
    if (message.role === "user") hasUserMessage = true;
    // A message without a run, such as a greeting, did not come from a model.
    if (!lastReplyAt && message.role === "bot" && message.runId && message.createdAt) {
      lastReplyAt = message.createdAt;
    }
    if (!hasOlderHistory && totalChars < PROMPT_CACHE_MIN_CHARS && message.blocks) {
      totalChars += selectableMessageText({ blocks: message.blocks }).length;
    }
  }

  if (!hasUserMessage) return null;
  if (!hasOlderHistory && totalChars < PROMPT_CACHE_MIN_CHARS) return null;
  return lastReplyAt ?? snapshot.latestTerminal?.completedAt ?? null;
}

/** Whether the active thread likely still has a warm prompt cache for the current provider. */
export function hasWarmPromptCache(
  lastReplyAt: string | null | undefined,
  provider?: string | null,
  now = Date.now(),
): boolean {
  if (!lastReplyAt) return false;
  const ts = Date.parse(lastReplyAt);
  if (!Number.isFinite(ts)) return false;
  const windowMs = (provider && PROMPT_CACHE_WINDOW_MS[provider]) || DEFAULT_PROMPT_CACHE_WINDOW_MS;
  const ageMs = now - ts;
  return ageMs >= -60_000 && ageMs < windowMs;
}
