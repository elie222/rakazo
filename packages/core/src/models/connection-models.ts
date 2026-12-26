import type { ModelCatalogEntry, ModelCredential, ModelSettings } from "@rakazo/contracts";
import { canonicalPiProviderId, OPENAI_COMPATIBLE_PROVIDER_ID } from "@rakazo/contracts";
import { compatibleModelLabel, newestModelsFirst } from "./model-providers.js";

/** Whether a model on this connection has settings of its own, not just its card's. */
export function modelHasOwnSettings(
  credential: Pick<ModelCredential, "modelSettings">,
  modelId: string,
): boolean {
  return Object.keys(credential.modelSettings?.[modelId] ?? {}).length > 0;
}

/** One model a connection runs, with the settings saved for it. */
export type ConnectionModel = {
  id: string;
  label: string;
  readOnly?: boolean;
  settings?: ModelSettings;
};

type ListedCredential = Pick<
  ModelCredential,
  | "id"
  | "provider"
  | "authKind"
  | "modelLabels"
  | "modelSettingsReadOnly"
  | "modelId"
  | "enabledModelIds"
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
 * Whether a model on this connection has settings someone may need: any model on a compatible
 * server, one its provider lists that the catalog cannot describe, or one already carrying its
 * own limits or the connection-wide ones saved before models had their own.
 */
export function modelSettingsEditable(
  credential: Pick<
    ModelCredential,
    "provider" | "modelSettings" | "maxTokens" | "contextWindow" | "modelSettingsReadOnly"
  >,
  entry: Pick<ModelCatalogEntry, "live"> | undefined,
  modelId: string,
): boolean {
  if (credential.modelSettingsReadOnly) return false;
  return (
    credential.provider === OPENAI_COMPATIBLE_PROVIDER_ID ||
    entry?.live === true ||
    modelHasOwnSettings(credential, modelId) ||
    credential.maxTokens !== undefined ||
    credential.contextWindow !== undefined
  );
}

/**
 * The models on a connection whose settings someone may need to set (`modelSettingsEditable`).
 * Models with their own settings come first, then a catalog's newest first.
 */
export function connectionModels(
  credential: ListedCredential,
  catalog: readonly ListedEntry[],
): ConnectionModel[] {
  if (credential.modelSettingsReadOnly)
    return servedModels(credential, catalog).map(({ id, label }) => ({
      id,
      label,
      readOnly: true,
    }));
  const models = servedModels(credential, catalog)
    .filter((model) => modelSettingsEditable(credential, model.entry, model.id))
    .map(({ id, label }) => ({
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
