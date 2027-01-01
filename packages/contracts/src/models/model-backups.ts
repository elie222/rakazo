import type { ModelBackupChoice, ModelCatalogEntry, ModelCredential } from "./model-connections.js";
import {
  OPENAI_COMPATIBLE_PROVIDER_ID,
  OPENAI_COMPATIBLE_PROVIDER_NAME,
} from "./model-connections.js";
import { canonicalPiProviderId } from "./model-provider.js";
import type { ModelRoleChoice } from "./model-roles.js";

export function compatibleModelLabel(
  labels: Readonly<Record<string, string>> | undefined,
  id: string,
  fallback = id,
): string {
  return labels && Object.hasOwn(labels, id) ? labels[id] || fallback : fallback;
}

// Web options collapse whitespace. Compare what readers see while preserving the original labels.
export function visibleModelLabel(label: string) {
  return label.trim().replace(/\s+/g, " ");
}

// Keep the next suffix per visible title, including IDs that differ only in whitespace.
function labelAllocator(reserved: Set<string>, keyOf = visibleModelLabel) {
  const next = new Map<string, number>();
  return (base: string) => {
    const key = keyOf(base);
    if (!reserved.has(key)) {
      reserved.add(key);
      return base;
    }
    let suffix = next.get(key) ?? 2;
    while (reserved.has(keyOf(`${base} (${suffix})`))) suffix++;
    next.set(key, suffix + 1);
    reserved.add(keyOf(`${base} (${suffix})`));
    return `${base} (${suffix})`;
  };
}

/** Number duplicate server headings once per connection, reserving real names first. */
export function distinctConnectionNames(
  entries: readonly (readonly [string, string])[],
  fixed: readonly string[] = [],
) {
  const names = new Map(entries);
  const inlineKey = (name: string) =>
    visibleModelLabel(withConnectionName("", visibleModelLabel(name)));
  const used = new Set(fixed.map(inlineKey));
  const allocate = labelAllocator(
    new Set([...used, ...Array.from(names.values(), inlineKey)]),
    inlineKey,
  );
  // Credential CUIDs sort by creation time. The list itself reorders on every edit.
  for (const [id, label] of [...names].sort(([a], [b]) => a.localeCompare(b))) {
    const key = inlineKey(label);
    if (used.has(key)) names.set(id, allocate(label));
    used.add(key);
  }
  return names;
}

/** Only add routing ids where the server name alone would be ambiguous. */
export function distinctModelLabels(ids: readonly string[], labels: Record<string, string>) {
  const counts = new Map<string, number>();
  for (const id of new Set(ids)) {
    const name = visibleModelLabel(compatibleModelLabel(labels, id));
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const allocate = labelAllocator(new Set(counts.keys()));
  return Object.fromEntries(
    Object.entries(labels).map(([id, name]) => {
      if ((counts.get(visibleModelLabel(name)) ?? 0) < 2) return [id, name];
      const base = `${name} (${id})`;
      return [id, allocate(base)];
    }),
  );
}

/** Reserve the localized manual action only in discovery menus, including for unnamed IDs. */
export function modelMenuLabels(
  ids: readonly string[],
  labels: Record<string, string> | undefined,
  manual: string,
) {
  const action = visibleModelLabel(manual);
  const conflicts = ids.filter(
    (id) => visibleModelLabel(compatibleModelLabel(labels, id)) === action,
  );
  if (!conflicts.length) return labels;
  const allocate = labelAllocator(
    new Set(ids.map((id) => visibleModelLabel(compatibleModelLabel(labels, id)))),
  );
  const result = new Map(Object.entries(labels ?? {}));
  for (const id of conflicts) {
    const name = compatibleModelLabel(labels, id);
    result.set(id, allocate(name === id ? name : `${name} (${id})`));
  }
  return Object.fromEntries(result);
}

/** Server names take precedence over catalog placeholders in role menus and selected rows. */
export function connectedModelLabel(
  credential: ModelCredential | undefined,
  modelId: string,
  entry: ModelCatalogEntry | undefined,
): string {
  const labels =
    credential?.provider === OPENAI_COMPATIBLE_PROVIDER_ID || credential?.authKind === "cli"
      ? credential.modelLabels
      : undefined;
  return compatibleModelLabel(labels, modelId, entry && !entry.placeholder ? entry.label : modelId);
}

/** A deployment or credit offering never borrows a personal server's name for the same ID. */
export function roleModelLabel(
  choice: ModelRoleChoice,
  entry: ModelCatalogEntry | undefined,
  credential: ModelCredential | undefined,
  deploymentManaged: boolean,
) {
  if (deploymentManaged || choice.creditOfferingId)
    return entry?.offeringLabel ?? connectedModelLabel(undefined, choice.modelId, entry);
  return connectedModelLabel(credential, choice.modelId, entry);
}

export type ConnectedBackupOption = ModelBackupChoice & {
  label: string;
  providerName: string;
  /** The connection serving it; absent for a deployment-managed model. */
  credentialId?: string;
  creditOfferingId?: string;
  /** The connection's name, or the provider's for a deployment-managed model. */
  connectionName: string;
};

/** Provider and model only, so a model keeps its effort on whichever connection runs it. */
export function backupChoiceKey(choice: ModelBackupChoice): string {
  return JSON.stringify([canonicalPiProviderId(choice.provider), choice.modelId]);
}

/** One row of a role list: the same model on two connections is two rows. */
export function modelRoleChoiceKey(
  choice: ModelBackupChoice & { credentialId?: string | null; creditOfferingId?: string | null },
): string {
  return JSON.stringify([
    canonicalPiProviderId(choice.provider),
    choice.modelId,
    modelRoleConnectionId(choice) ?? null,
  ]);
}

/** Pinned rows keep their numbered server label. Automatic rows name the provider only. */
export function roleConnectionNames(
  choice: ModelRoleChoice,
  options: readonly ConnectedBackupOption[],
  credits: string,
  defaults: (providerName?: string) => { providerName: string; connectionName: string },
) {
  const key = choice.credentialId ? modelRoleChoiceKey : backupChoiceKey;
  const wanted = key(choice);
  const option = options.find((row) => key(row) === wanted);
  const names = defaults(option?.providerName);
  if (choice.creditOfferingId) return { ...names, connectionName: credits };
  return choice.credentialId && option
    ? { ...names, connectionName: option.connectionName }
    : names;
}

export function canAddModelRoleChoice(
  choice: ModelRoleChoice,
  existing: readonly ModelRoleChoice[],
): boolean {
  const key = modelRoleChoiceKey(choice);
  const model = backupChoiceKey(choice);
  return !existing.some(
    (item) =>
      modelRoleChoiceKey(item) === key ||
      (!modelRoleConnectionId(item) && backupChoiceKey(item) === model),
  );
}

/** A runtime identity keeps funding distinct through retries and checkpoints. */
export function modelRoleConnectionId(choice: {
  credentialId?: string | null;
  creditOfferingId?: string | null;
}): string | undefined {
  return choice.creditOfferingId
    ? `credits:${choice.creditOfferingId}`
    : (choice.credentialId ?? undefined);
}
export function creditOfferingFromConnectionId(connectionId?: string | null): string | undefined {
  return connectionId?.startsWith("credits:") ? connectionId.slice("credits:".length) : undefined;
}

/**
 * What a provider is called on screen: the plan people pay for when they sign in with one
 * (`auth` is a saved credential's kind or an onboarding option), else the catalog's name.
 */
export function providerDisplayName(
  entry: Pick<ModelCatalogEntry, "provider" | "providerName" | "subscriptionName" | "auth">,
  auth?: string,
): string {
  const signedIn = entry.auth === "oauth" || auth === "oauth" || auth === "sign-in";
  return (signedIn && entry.subscriptionName) || (entry.providerName ?? entry.provider);
}

/**
 * The name of a provider offered for a new personal connection. Hosted models can carry
 * their service's name; the compatible connection itself is still a custom server.
 */
export function connectionProviderName(
  entry: Pick<ModelCatalogEntry, "provider" | "providerName" | "subscriptionName" | "auth">,
): string {
  return entry.provider === OPENAI_COMPATIBLE_PROVIDER_ID
    ? OPENAI_COMPATIBLE_PROVIDER_NAME
    : providerDisplayName(entry);
}

/**
 * How a connection is named: its own label, prefixed by the provider when the label
 * does not already say which provider it is (a renamed key or a signed-in account).
 */
export function connectionDisplayName(
  credential: Pick<ModelCredential, "provider" | "label" | "endpointName">,
  providerName: string,
  /** Other names a default label may carry, such as the catalog's "Anthropic" for "Claude subscription". */
  defaultNames: readonly string[] = [],
): string {
  const provider =
    credential.provider === OPENAI_COMPATIBLE_PROVIDER_ID
      ? (credential.endpointName ?? providerName)
      : providerName;
  const label = credential.label.trim();
  const folded = label.toLowerCase();
  if (
    !label ||
    folded === credential.provider.toLowerCase() ||
    folded === providerName.toLowerCase() ||
    (credential.provider === OPENAI_COMPATIBLE_PROVIDER_ID && folded === "openai-compatible") ||
    defaultNames.some((name) => name.toLowerCase() === folded)
  )
    return provider;
  if (folded.startsWith(provider.toLowerCase())) return label;
  return `${provider} (${label})`;
}

function isRedundantOAuthEmail(
  credential: Pick<ModelCredential, "provider" | "label"> & { authKind?: string },
  siblings?: readonly Pick<ModelCredential, "provider">[],
): boolean {
  if (!siblings || credential.authKind !== "oauth" || !credential.label.includes("@")) return false;
  const provider = canonicalPiProviderId(credential.provider);
  return siblings.filter((other) => canonicalPiProviderId(other.provider) === provider).length <= 1;
}

export function modelConnectionNames(
  entry: Pick<
    ModelCatalogEntry,
    "provider" | "providerName" | "subscriptionName" | "auth" | "managed"
  >,
  credential?: Pick<ModelCredential, "provider" | "label" | "endpointName"> & { authKind?: string },
  /**
   * The account's connections, when naming a row in a list. With only one sign-in for a provider,
   * its automatic email label is omitted so the list stays scannable.
   */
  siblings?: readonly Pick<ModelCredential, "provider">[],
): { providerName: string; connectionName: string } {
  const providerName =
    !credential && entry.managed
      ? (entry.providerName ?? entry.provider)
      : credential && entry.provider === OPENAI_COMPATIBLE_PROVIDER_ID
        ? OPENAI_COMPATIBLE_PROVIDER_NAME
        : providerDisplayName(entry, credential?.authKind);
  return {
    providerName,
    connectionName:
      credential && !isRedundantOAuthEmail(credential, siblings)
        ? connectionDisplayName(credential, providerName, [entry.providerName ?? entry.provider])
        : providerName,
  };
}

/**
 * "Model (OpenRouter)", folding a named connection in so it reads "Model (OpenRouter, Work)"
 * instead of nesting brackets.
 */
export function withConnectionName(label: string, connection: string): string {
  const open = connection.endsWith(")") ? connection.lastIndexOf(" (", connection.length - 4) : -1;
  const named =
    open > 0 ? `${connection.slice(0, open)}, ${connection.slice(open + 2, -1)}` : connection;
  return `${label} (${named})`;
}

/**
 * Models a role can pick, grouped by the connection that runs them: every connection of a
 * provider offers that provider's models, and deployment-managed models need none.
 */
export function connectedBackupOptions(
  catalog: ModelCatalogEntry[],
  credentials: ModelCredential[],
  /** Screen work needs a model that accepts images, on a connection of the member's own. */
  computerUse = false,
  /** Personal CLI connections can only run as the main primary model, not as backups or other roles. */
  includeCli = false,
): ConnectedBackupOption[] {
  const connections = new Map<string, ModelCredential[]>();
  for (const credential of credentials) {
    const provider = canonicalPiProviderId(credential.provider);
    connections.set(provider, [...(connections.get(provider) ?? []), credential]);
  }
  const entries = new Map<string, ModelCatalogEntry[]>();
  for (const entry of catalog) {
    if (entry.provider === OPENAI_COMPATIBLE_PROVIDER_ID || entry.placeholder) continue;
    const provider = canonicalPiProviderId(entry.provider);
    entries.set(provider, [...(entries.get(provider) ?? []), entry]);
  }
  const options: ConnectedBackupOption[] = [];
  for (const [provider, models] of entries) {
    const owners = connections.get(provider) ?? [];
    const option = (entry: ModelCatalogEntry, connection?: ModelCredential) => {
      const names = modelConnectionNames(entry, connection, credentials);
      return {
        provider: entry.provider,
        modelId: entry.id,
        label: entry.label,
        providerName: names.providerName,
        ...(connection ? { credentialId: connection.id } : {}),
        connectionName: names.connectionName,
      };
    };
    for (const entry of models) {
      if (!entry.creditOfferingId || (computerUse && entry.images === false)) continue;
      options.push({
        ...option(entry),
        label: entry.offeringLabel ?? entry.label,
        creditOfferingId: entry.creditOfferingId,
        connectionName: "Rakazo credits",
      });
    }
    if (owners.length === 0) {
      if (!computerUse)
        options.push(
          ...models
            .filter((entry) => entry.managed && !entry.creditOfferingId)
            .map((entry) => option(entry)),
        );
      continue;
    }
    for (const connection of owners)
      options.push(
        ...models
          .filter((entry) => !entry.credentialIds || entry.credentialIds.includes(connection.id))
          .map((entry) => option(entry, connection)),
      );
  }
  // Number all servers before a role filters out models.
  const compatible = OPENAI_COMPATIBLE_PROVIDER_ID;
  const compatibleName = OPENAI_COMPATIBLE_PROVIDER_NAME;
  const names = distinctConnectionNames(
    (connections.get(compatible) ?? []).map(
      (c) => [c.id, connectionDisplayName(c, compatibleName)] as const,
    ),
  );
  for (const credential of credentials) {
    const isCompatible = credential.provider === OPENAI_COMPATIBLE_PROVIDER_ID;
    const isCli = credential.authKind === "cli";
    if (!isCompatible && (!isCli || !includeCli || computerUse)) continue;
    if (
      isCli &&
      !catalog.some(
        (candidate) =>
          candidate.provider === credential.provider &&
          (candidate.cliRuntime || candidate.auth === "cli"),
      )
    )
      continue;
    const seen = new Set<string>();
    for (const raw of credential.enabledModelIds ?? [credential.modelId ?? ""]) {
      const modelId = raw.trim();
      if (!modelId || modelId === credential.displayOnlyModelId || seen.has(modelId)) continue;
      if (isCompatible && computerUse && !credential.visionModelIds?.includes(modelId)) continue;
      seen.add(modelId);
      const entry = catalog.find(
        (candidate) =>
          candidate.provider === credential.provider &&
          (candidate.id === modelId || (isCli && candidate.placeholder)),
      );
      const providerEntry =
        entry ?? catalog.find((candidate) => candidate.provider === credential.provider);
      const providerName = providerEntry?.providerName ?? credential.provider;
      options.push({
        provider: credential.provider,
        modelId,
        label: connectedModelLabel(credential, modelId, entry),
        providerName,
        credentialId: credential.id,
        connectionName: names.get(credential.id) ?? connectionDisplayName(credential, providerName),
      });
    }
  }
  return options;
}

export function filterRoleConnectProviders<T extends { id: string; auth?: string }>(
  providers: readonly T[],
  catalog: readonly ModelCatalogEntry[],
  includeCli: boolean,
): T[] {
  if (includeCli) return [...providers];
  const cliProviders = new Set(
    catalog
      .filter((entry) => entry.cliRuntime || entry.auth === "cli")
      .map((entry) => entry.provider),
  );
  return providers.filter((provider) => provider.auth !== "cli" && !cliProviders.has(provider.id));
}

/** Whether moving a role row to `target` keeps any CLI choice in the primary (index 0) slot. */
export function canMoveModelRoleRow<T>(
  rows: readonly T[],
  index: number,
  target: number,
  hiddenPrimaryCount: number,
  isCliRow: (row: T) => boolean,
): boolean {
  if (target < hiddenPrimaryCount || target >= rows.length || target === index) return false;
  const moving = rows[index];
  if (!moving) return false;
  if (isCliRow(moving) && target > 0) return false;
  if (target === 0 && index > 0 && rows[0] && isCliRow(rows[0])) return false;
  return true;
}

export function moveBackupChoice(
  choices: ModelBackupChoice[],
  index: number,
  direction: -1 | 1,
): ModelBackupChoice[] {
  const target = index + direction;
  if (index < 0 || index >= choices.length || target < 0 || target >= choices.length) {
    return choices;
  }
  const next = [...choices];
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}

export function sameBackupChoices(left: ModelBackupChoice[], right: ModelBackupChoice[]): boolean {
  return (
    left.length === right.length &&
    left.every(
      (choice, index) =>
        canonicalPiProviderId(choice.provider) ===
          canonicalPiProviderId(right[index]?.provider ?? "") &&
        choice.modelId === right[index]?.modelId,
    )
  );
}
