import type {
  ModelApiProtocol,
  ModelCatalogEntry,
  ModelConnectInput,
  ModelCredential,
  ModelHeaderRow,
  SettingsScope,
  ThinkingLevel,
} from "@rakazo/contracts";
import {
  compatibleEndpointPresets,
  ModelHeaderRowsSchema,
  matchCompatibleEndpointPreset,
  modelHeadersInput,
  modelRoutingInput,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  OPENAI_COMPATIBLE_PROVIDER_NAME,
  openAiCompatibleConnectReady,
  savedCompatibleEndpointMatches,
} from "@rakazo/contracts";
import { clampCatalogThinkingLevel, pickCatalogModelId } from "./model-providers.js";

type CatalogModel = Pick<
  ModelCatalogEntry,
  | "provider"
  | "id"
  | "auth"
  | "recommended"
  | "thinkingLevels"
  | "routingFields"
  | "dataRetentionControl"
  | "endpointPresets"
>;
type DefaultModel = { defaultProvider: string | null; defaultModel: string | null };

/** What a connection form edits, as the strings and toggles its fields hold. */
export type ConnectionFormFields = {
  enabledModelIds: string[];
  baseUrl: string;
  apiProtocol: ModelApiProtocol;
  thinkingLevel: ThinkingLevel | null;
  accountId: string;
  gatewayId: string;
  projectId?: string;
  region?: string;
  /** Present only for a provider that can restrict data retention. */
  zeroDataRetention?: boolean;
  /** Present only when the connected account offers Daybreak (or already has it on). */
  daybreak?: boolean;
};

/** Model to keep selected after a personal CLI probe returns the models it offers. */
export function pickCliModelId(
  models: readonly string[],
  current: string,
  defaultModelId?: string,
): string {
  const trimmed = current.trim();
  if (trimmed && models.includes(trimmed)) return trimmed;
  return defaultModelId && models.includes(defaultModelId) ? defaultModelId : (models[0] ?? "");
}

/**
 * The model a connection form opens on. An OpenAI-compatible connection keeps its own model, so
 * a new one starts empty rather than borrowing another server's. A catalog provider keeps the
 * model on screen while the catalog still lists it, else the connection's, else the default's.
 */
export function connectionFormModelId(input: {
  catalog: readonly CatalogModel[];
  provider: string;
  credential?: Pick<ModelCredential, "modelId" | "displayOnlyModelId" | "preferenceModelId">;
  defaults?: DefaultModel | null;
  current?: string;
}): string {
  const { catalog, provider, credential, defaults, current } = input;
  if (
    provider === OPENAI_COMPATIBLE_PROVIDER_ID ||
    catalog.some((entry) => entry.provider === provider && entry.auth === "cli")
  ) {
    if (credential?.displayOnlyModelId) return credential.preferenceModelId ?? "";
    return credential?.modelId ?? "";
  }
  return (
    catalog.find((entry) => entry.provider === provider && entry.id === current)?.id ??
    pickCatalogModelId(
      catalog,
      provider,
      credential?.modelId ??
        (provider === defaults?.defaultProvider ? defaults.defaultModel : null),
    )
  );
}

/**
 * The fields a form shows for a saved connection, or a new one when `credential` is undefined.
 * A stored effort is bound to the model it was saved with, and is clamped to what `modelId` runs.
 */
export function connectionFormFields(input: {
  catalog: readonly CatalogModel[];
  provider: string;
  modelId: string;
  credential?: Pick<
    ModelCredential,
    | "modelId"
    | "enabledModelIds"
    | "baseUrl"
    | "apiProtocol"
    | "thinkingLevel"
    | "accountId"
    | "gatewayId"
    | "projectId"
    | "region"
    | "zeroDataRetention"
    | "daybreak"
    | "daybreakControl"
  >;
  /** Prefills a new OpenAI-compatible connection, such as a hosted preset. */
  presetBaseUrl?: string;
}): ConnectionFormFields {
  const { catalog, provider, modelId, credential, presetBaseUrl } = input;
  const compatible = provider === OPENAI_COMPATIBLE_PROVIDER_ID;
  return {
    enabledModelIds: credential?.enabledModelIds ?? [],
    baseUrl: compatible ? (credential?.baseUrl ?? presetBaseUrl ?? "") : "",
    apiProtocol:
      credential?.apiProtocol ??
      (compatible
        ? matchCompatibleEndpointPreset(compatibleEndpointPresets(catalog), presetBaseUrl)
            ?.apiProtocol
        : undefined) ??
      "chat-completions",
    // An OpenAI-compatible model's effort is chosen where its model is used.
    thinkingLevel: compatible
      ? null
      : (clampCatalogThinkingLevel(
          credential?.modelId === modelId ? credential.thinkingLevel : null,
          catalog.find((entry) => entry.provider === provider && entry.id === modelId)
            ?.thinkingLevels,
        ) as ThinkingLevel | null),
    accountId: credential?.accountId ?? "",
    gatewayId: credential?.gatewayId ?? "",
    ...(catalog.some(
      (entry) => entry.provider === provider && entry.routingFields?.includes("projectId"),
    )
      ? { projectId: credential?.projectId ?? "", region: credential?.region ?? "global" }
      : {}),
    ...(catalog.some((entry) => entry.provider === provider && entry.dataRetentionControl)
      ? { zeroDataRetention: credential?.zeroDataRetention === true }
      : {}),
    ...(credential?.daybreakControl === true || credential?.daybreak === true
      ? { daybreak: credential.daybreak === true }
      : {}),
  };
}

/** Whether a catalog provider's data retention toggle differs from the saved connection. */
export function dataRetentionDirty(
  selected: Pick<ModelCatalogEntry, "dataRetentionControl">,
  zeroDataRetention: boolean | undefined,
  credential?: Pick<ModelCredential, "zeroDataRetention">,
): boolean {
  return (
    selected.dataRetentionControl === true &&
    (zeroDataRetention === true) !== (credential?.zeroDataRetention === true)
  );
}

/** Whether a ChatGPT connection's Daybreak toggle differs from the saved connection. */
export function daybreakDirty(
  daybreak: boolean | undefined,
  credential?: Pick<ModelCredential, "authKind" | "daybreak" | "daybreakControl">,
): boolean {
  return (
    credential?.authKind === "oauth" &&
    (credential.daybreakControl === true || credential.daybreak === true) &&
    (daybreak === true) !== (credential.daybreak === true)
  );
}

/** Whether an OpenAI-compatible form can save: a URL, a model, valid headers, and a key if one is needed. */
export function compatibleConnectionReady(input: {
  apiKey: string;
  baseUrl: string;
  modelId: string;
  headerRows: ModelHeaderRow[] | null;
  credential?: Pick<ModelCredential, "hasKey" | "baseUrl">;
  /** The endpoint is a hosted preset, which always needs a key. */
  keyRequired?: boolean;
}): boolean {
  const { apiKey, credential, headerRows, keyRequired, modelId } = input;
  const baseUrl = input.baseUrl.trim();
  return openAiCompatibleConnectReady({
    apiKey:
      apiKey ||
      (credential?.hasKey && savedCompatibleEndpointMatches(baseUrl, credential.baseUrl)
        ? "stored"
        : ""),
    baseUrl,
    modelId:
      headerRows !== null && !ModelHeaderRowsSchema.safeParse(headerRows).success ? "" : modelId,
    keyRequired,
  });
}

export type ConnectionFormDraft = Omit<ConnectionFormFields, "enabledModelIds"> & {
  sessionAffinity?: boolean;
  apiKey: string;
  modelId: string;
  enabledModelIds: readonly string[];
  headerRows: ModelHeaderRow[] | null;
};

export type ModelConnectRequest =
  | { status: "incomplete" }
  | {
      status: "ready";
      input: ModelConnectInput;
      /** A catalog provider's save without a new key: gateway ids only. */
      savingWithoutKey: boolean;
      /** The model the saved connection runs. */
      activeModelId: string;
    };

/**
 * The `models.connect` input for a connection form. `settingsOnly` saves a catalog provider's
 * gateway ids without the key field. `makeDefault` is sent with its scope when set.
 */
export function modelConnectRequest(input: {
  form: ConnectionFormDraft;
  selected: Pick<
    ModelCatalogEntry,
    | "provider"
    | "providerName"
    | "id"
    | "auth"
    | "thinkingLevels"
    | "routingFields"
    | "dataRetentionControl"
  >;
  credential?: Pick<
    ModelCredential,
    | "modelId"
    | "thinkingLevel"
    | "projectId"
    | "region"
    | "baseUrl"
    | "cacheCapabilities"
    | "authKind"
    | "daybreak"
    | "daybreakControl"
  >;
  credentialId: string | null;
  settingsOnly?: boolean;
  makeDefault?: { makeDefault: boolean; scope: SettingsScope };
}): ModelConnectRequest {
  const { form, selected, credential, credentialId, settingsOnly = false, makeDefault } = input;
  const compatible = selected.provider === OPENAI_COMPATIBLE_PROVIDER_ID;
  const baseUrl = form.baseUrl.trim();
  const modelId = form.modelId.trim();
  const label = compatible
    ? OPENAI_COMPATIBLE_PROVIDER_NAME
    : (selected.providerName ?? selected.provider);
  if (selected.auth === "cli") {
    if (!modelId) return { status: "incomplete" };
    return {
      status: "ready",
      savingWithoutKey: Boolean(credential),
      activeModelId: modelId,
      input: {
        provider: selected.provider,
        cli: true,
        modelId,
        enabledModelIds: form.enabledModelIds.length ? [...form.enabledModelIds] : [modelId],
        ...makeDefault,
        label,
        credentialId,
      },
    };
  }
  const newKey = settingsOnly ? "" : form.apiKey.trim();
  const savingWithoutKey = !compatible && !newKey;
  const activeModelId = compatible ? modelId : selected.id;
  if (compatible) {
    if (!baseUrl || !modelId) return { status: "incomplete" };
  } else if (savingWithoutKey) {
    if (!credential) return { status: "incomplete" };
  } else if (newKey.length < 8) {
    return { status: "incomplete" };
  }
  // The staged effort belongs to the model on screen. Clamp it before a save so a previous
  // model's level cannot stick.
  const thinkingLevel = clampCatalogThinkingLevel(
    form.thinkingLevel,
    selected.thinkingLevels,
  ) as ThinkingLevel | null;
  if (compatible) {
    const cache = savedCompatibleEndpointMatches(baseUrl, credential?.baseUrl)
      ? credential?.cacheCapabilities
      : undefined;
    return {
      status: "ready",
      savingWithoutKey,
      activeModelId,
      input: {
        provider: selected.provider,
        baseUrl,
        apiProtocol: form.apiProtocol,
        ...(form.sessionAffinity !== undefined &&
        form.sessionAffinity !== (cache?.sessionAffinity ?? false)
          ? {
              cacheCapabilities: {
                scope: "connection",
                ...cache,
                sessionAffinity: form.sessionAffinity,
              },
            }
          : {}),
        headers: modelHeadersInput(form.headerRows),
        modelId,
        // The server adds the default itself.
        enabledModelIds: form.enabledModelIds.filter((id) => id !== modelId),
        ...makeDefault,
        apiKey: form.apiKey.trim() || undefined,
        label,
        credentialId,
      },
    };
  }
  const modelChanged = (credential?.modelId ?? null) !== (activeModelId || null);
  const storedThinking =
    credential?.modelId === selected.id ? (credential.thinkingLevel ?? null) : null;
  return {
    status: "ready",
    savingWithoutKey,
    activeModelId,
    input: {
      provider: selected.provider,
      ...(newKey ? { apiKey: newKey } : {}),
      ...modelRoutingInput(selected.routingFields, form, credential),
      // Always explicit, so turning it off clears the stored value.
      ...(selected.dataRetentionControl
        ? { zeroDataRetention: form.zeroDataRetention === true }
        : {}),
      ...(credential?.authKind === "oauth" &&
      (credential.daybreakControl === true || credential.daybreak === true)
        ? { daybreak: form.daybreak === true }
        : {}),
      modelId: selected.id,
      // A save without a key leaves the stored effort alone while the model and effort stay
      // put. Changing either sends the clamped level, including null, so the previous
      // model's effort is not reused.
      ...(!savingWithoutKey || modelChanged || (form.thinkingLevel ?? null) !== storedThinking
        ? { thinkingLevel }
        : {}),
      ...makeDefault,
      label,
      credentialId,
    },
  };
}
