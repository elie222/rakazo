import type {
  Me,
  ModelApiProtocol,
  ModelCatalogEntry,
  ModelCredential,
  ModelHeaderRow,
  ThinkingLevel,
} from "@rakazo/contracts";
import {
  compatibleModelLabel,
  modelMenuLabels,
  providerDisplayName,
  visibleModelLabel,
} from "@rakazo/contracts/model-backups";
import {
  MAX_ENABLED_MODEL_IDS,
  MODEL_API_PROTOCOLS,
  ModelApiProtocolSchema,
  modelRoutingForm,
  OPENAI_COMPATIBLE_PROVIDER_ID,
} from "@rakazo/contracts/model-connections";
import { ModelHeaderRowsSchema } from "@rakazo/contracts/model-headers";
import {
  compatibleEndpointPresets,
  matchCompatibleEndpointPreset,
  savedCompatibleEndpointMatches,
} from "@rakazo/contracts/openai-compatible-ui";
import {
  modelConnectionFormSecrets,
  sanitizeModelConnectionError,
} from "@rakazo/core/model-connection-error";
import {
  compatibleConnectionReady,
  connectionFormFields,
  connectionFormModelId,
  modelConnectRequest,
} from "@rakazo/core/model-connection-form";
import { waitForModelOAuthCompletion } from "@rakazo/core/model-oauth";
import { compatibleModelDiscovery, discoveredModelLabels } from "@rakazo/core/model-probe";
import {
  clampCatalogThinkingLevel,
  compatibleModelRows,
  savedCompatibleModelIds,
} from "@rakazo/core/model-providers";
import { isFirstModelConnection } from "@rakazo/core/model-role-settings";
import { connectionModels } from "@rakazo/core/model-settings-form";
import { englishModelRefreshNotice } from "@rakazo/i18n/model-refresh";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { ApiError, Refusal, reply, rethrowBake, rpc } from "../api/client.ts";
import { connectableByKey, connectionNames, modelRef } from "./providers.ts";

type Form = Result<"modelConnection">;

/** A connect checks the key with the provider, which can take a while. */
const CONNECT_TIMEOUT_MS = 60_000;
const SCOPE = "account" as const;
const PROTOCOL_CHOICES = [{ key: "auto", title: "Automatic" }, ...MODEL_API_PROTOCOLS];

const NO_FORM: Form = {
  loaded: false,
  error: "",
  title: "",
  providerKey: "",
  credentialId: "",
  canRefreshModels: false,
  compatible: false,
  presetUrls: [],
  publicModels: false,
  baseUrl: "",
  apiProtocol: "auto",
  protocols: PROTOCOL_CHOICES,
  acceptsKey: false,
  hasKey: false,
  headerNames: [],
  enabledModelIds: [],
  enabledModelLimit: MAX_ENABLED_MODEL_IDS,
  signIn: false,
  signInLabel: "",
  setupLabel: "",
  setupUrl: "",
  setupNote: "",
  signInMissing: false,
  serverNote: "",
  routing: [],
  legacyRoute: false,
  accountId: "",
  gatewayId: "",
  projectId: "",
  region: "global",
  retention: false,
  retentionOn: false,
  modelId: "",
  models: [],
  ownModels: [],
};

type Setup = {
  me: Me;
  catalog: ModelCatalogEntry[];
  credentials: ModelCredential[];
  credential: ModelCredential | undefined;
  provider: string;
  presetBaseUrl: string | undefined;
};

/** The provider a form connects: a saved connection's, else the one its route names. */
async function setup(store: Store, key: string, credentialId: string): Promise<Setup> {
  const [me, catalog, credentials] = await Promise.all([
    rpc(store, "me", {}),
    rpc(store, "models/list", undefined),
    rpc(store, "models/credentials", undefined),
  ]);
  const credential = credentialId
    ? credentials.find((entry) => entry.id === credentialId)
    : undefined;
  if (credentialId && !credential) throw new Refusal("This connection is gone.");
  const connectable = credential ? undefined : connectableByKey(catalog, key);
  if (!credential && !connectable) throw new Refusal("This provider is no longer offered.");
  return {
    me,
    catalog,
    credentials,
    credential,
    provider: credential?.provider ?? connectable?.provider ?? "",
    presetBaseUrl: credential ? undefined : connectable?.baseUrl,
  };
}

function formState({ me, catalog, credential, provider, presetBaseUrl }: Setup, modelId = "") {
  const id = modelId || connectionFormModelId({ catalog, provider, credential, defaults: me });
  const fields = connectionFormFields({
    catalog,
    provider,
    modelId: id,
    credential,
    presetBaseUrl,
  });
  const models = catalog.filter((entry) => entry.provider === provider);
  const selected = models.find((entry) => entry.id === id) ?? models[0];
  return { modelId: id, fields, models, selected };
}

function routingFields(
  selected: ModelCatalogEntry | undefined,
  values: { accountId: string; gatewayId: string; projectId?: string; region?: string },
  credential: ModelCredential | undefined,
) {
  const { needsRouting, needsGateway, needsProject } = modelRoutingForm(
    selected?.routingFields,
    values,
    credential,
  );
  if (needsProject)
    return [
      { key: "projectId", label: "Project ID" },
      { key: "region", label: "Region" },
    ];
  if (!needsRouting) return [];
  return [
    { key: "accountId", label: "Account ID" },
    ...(needsGateway ? [{ key: "gatewayId", label: "Gateway ID" }] : []),
  ];
}

function usesHeaders(
  rows: ModelHeaderRow[] | null,
  credential: ModelCredential | undefined,
  baseUrl: string,
) {
  if (rows !== null) return rows.length > 0;
  return Boolean(
    credential?.headerNames?.length && savedCompatibleEndpointMatches(baseUrl, credential.baseUrl),
  );
}

/** A provider can repeat a short header value indistinguishably from ordinary text. */
function connectionError(
  message: string,
  apiKey: string,
  includesHeaders: boolean,
  fallback: string,
) {
  return includesHeaders
    ? fallback
    : sanitizeModelConnectionError(
        message,
        modelConnectionFormSecrets({ apiKey, headerRows: null }),
      );
}

function compatibleEndpoint(
  read: Setup,
  saved: ModelApiProtocol,
  baseUrl: string,
  protocol: string,
) {
  const preset = matchCompatibleEndpointPreset(compatibleEndpointPresets(read.catalog), baseUrl);
  const moved = !savedCompatibleEndpointMatches(baseUrl, read.credential?.baseUrl ?? "");
  const automatic = (moved && preset?.apiProtocol) || saved;
  const selected = ModelApiProtocolSchema.safeParse(protocol === "auto" ? automatic : protocol);
  if (!selected.success) throw new Refusal("Choose a supported protocol.");
  return { preset, apiProtocol: selected.data };
}

/** The sign-ins still waiting on their provider, so a cancel stops the wait before it saves. */
const signIns = new Map<string, AbortController>();

async function finishSignIn(store: Store, loginId: string) {
  const saved = await rpc(store, "models/finishOAuth", { loginId });
  return saved.id;
}

async function cancelSignIn(store: Store, loginId: string, reason: "cancelled" | "interrupted") {
  try {
    await rpc(store, "models/cancelOAuth", { loginId, reason });
  } catch (error) {
    rethrowBake(error);
    // A sign-in the server already ended has nothing left to stop; anything else is left to expire.
    console.warn("Could not stop the model sign-in.", error);
  }
}

export const connectionSources: Pick<
  Sources,
  | "modelConnection"
  | "modelEndpointPolicy"
  | "compatibleModels"
  | "validateModelHeaders"
  | "probeModels"
  | "refreshConnectionModels"
  | "connectModel"
  | "beginModelSignIn"
  | "finishModelSignIn"
  | "cancelModelSignIn"
> = {
  modelConnection: async ([key, credentialId], store) => {
    if (!key && !credentialId) return NO_FORM;
    let read: Setup;
    try {
      read = await setup(store, key, credentialId);
    } catch (error) {
      rethrowBake(error);
      if (error instanceof Refusal) return { ...NO_FORM, loaded: true, error: error.message };
      throw error;
    }
    const { me, catalog, credential, provider, presetBaseUrl } = read;
    const { modelId, fields, models, selected } = formState(read);
    const compatible = provider === OPENAI_COMPATIBLE_PROVIDER_ID;
    const preset = compatible
      ? matchCompatibleEndpointPreset(
          compatibleEndpointPresets(catalog),
          presetBaseUrl ?? credential?.baseUrl,
        )
      : undefined;
    const signInSetup = selected?.signInSetup;
    const offersSignIn = selected?.signIn !== undefined;
    const signedIn = credential?.authKind === "oauth";
    const acceptsKey = selected?.auth !== "oauth";
    const providerName = selected?.providerName ?? provider;
    return {
      loaded: true,
      error: "",
      title: credential
        ? connectionNames(catalog, credential).connectionName
        : (preset?.name ?? providerDisplayName(selected ?? { provider })),
      providerKey: key,
      credentialId: credential?.id ?? "",
      canRefreshModels: credential?.canRefreshModels === true,
      compatible,
      publicModels: preset?.publicModels === true,
      presetUrls: compatible
        ? compatibleEndpointPresets(catalog).map((entry) => entry.baseUrl)
        : [],
      baseUrl: fields.baseUrl,
      apiProtocol: fields.apiProtocol,
      protocols: PROTOCOL_CHOICES,
      acceptsKey,
      hasKey: credential?.hasKey === true,
      headerNames: credential?.headerNames ?? [],
      enabledModelIds: fields.enabledModelIds,
      enabledModelLimit: MAX_ENABLED_MODEL_IDS,
      signIn: !compatible && offersSignIn && (!signedIn || credential?.reconnectRequired === true),
      signInLabel: signedIn
        ? "Sign in again"
        : signInSetup
          ? "Get a sign-in code"
          : (selected?.oauthLabel ?? "Sign in"),
      setupLabel: signInSetup?.label ?? "",
      setupUrl: signInSetup?.url ?? "",
      setupNote: signInSetup?.note ?? "",
      signInMissing: !compatible && selected?.auth === "oauth" && !offersSignIn,
      serverNote:
        provider === me.hostCredentialProvider
          ? `Uses this server's own ${me.hostCredentialSource ?? ""} credentials to access ${providerName}.`
          : "",
      routing: compatible ? [] : routingFields(selected, fields, credential),
      legacyRoute:
        !compatible &&
        Boolean(selected?.routingFields?.includes("projectId")) &&
        Boolean(credential) &&
        !credential?.projectId &&
        !credential?.region,
      accountId: fields.accountId,
      gatewayId: fields.gatewayId,
      projectId: fields.projectId ?? "",
      region: fields.region ?? "global",
      retention: !compatible && selected?.dataRetentionControl === true,
      retentionOn: fields.zeroDataRetention === true,
      modelId,
      models: compatible
        ? fields.enabledModelIds.map((key) => ({
            key,
            title: compatibleModelLabel(
              credential?.originalModelNames,
              key,
              compatibleModelLabel(credential?.modelLabels, key),
            ),
          }))
        : !credential && acceptsKey
          ? models.map((entry) => ({ key: entry.id, title: entry.label }))
          : [],
      ownModels: credential
        ? connectionModels(credential, catalog).map((model) => ({
            key: modelRef(model.id),
            title: model.label,
            readOnly: model.readOnly === true,
          }))
        : [],
    };
  },

  modelEndpointPolicy: ([baseUrl, savedBaseUrl, hasKey, presets]) => {
    const savedAddress = savedCompatibleEndpointMatches(baseUrl, savedBaseUrl);
    return {
      preset: presets.some((url) => savedCompatibleEndpointMatches(baseUrl, url)),
      savedKey: hasKey && savedAddress,
      savedAddress,
    };
  },

  compatibleModels: ([saved, enabled, previous, discovered, preferSaved]) => {
    const found = discovered.map(({ key }) => key);
    const ids = compatibleModelRows(saved, enabled, found);
    const titles = (rows: typeof previous) =>
      Object.fromEntries(
        rows.filter(({ key, title }) => key !== title).map(({ key, title }) => [key, title]),
      );
    const names = discoveredModelLabels(
      ids,
      titles(previous),
      found,
      titles(discovered),
      preferSaved,
    );
    const labels = modelMenuLabels(ids, names, "Other model…");
    const choice = (key: string) => ({
      key,
      title: visibleModelLabel(compatibleModelLabel(labels, key)),
    });
    return { rows: ids.map(choice), menu: found.map(choice) };
  },

  validateModelHeaders: ([headerRows, revision]) => {
    if (headerRows.some(({ name, value }) => !name.trim() || !value))
      return { revision, ready: false, row: -1, error: "" };
    const parsed = ModelHeaderRowsSchema.safeParse(headerRows);
    if (parsed.success) return { revision, ready: true, row: -1, error: "" };
    const [row, field] = parsed.error.issues[0]?.path ?? [];
    if (typeof row !== "number")
      return { revision, ready: false, row: -1, error: "Use up to eight different header names." };
    return {
      revision,
      ready: false,
      row,
      error:
        field === "name"
          ? "Enter an HTTP header name that isn’t reserved."
          : "Use up to 1,024 printable ASCII characters.",
    };
  },

  // The models an OpenAI-compatible server lists, once its address (and key, where it needs one)
  // says enough to ask.
  probeModels: async (
    [key, credentialId, baseUrl, apiKey, protocol, asked, replaceHeaders, rows],
    store,
  ) => {
    const headerRows = replaceHeaders ? rows : null;
    let includesHeaders = usesHeaders(headerRows, undefined, baseUrl);
    try {
      const read = await setup(store, key, credentialId);
      includesHeaders = usesHeaders(headerRows, read.credential, baseUrl);
      const { fields } = formState(read);
      const { preset, apiProtocol } = compatibleEndpoint(
        read,
        fields.apiProtocol,
        baseUrl,
        protocol,
      );
      const input = compatibleModelDiscovery({
        baseUrl,
        apiKey,
        apiProtocol,
        headerRows,
        preset,
        credential: read.credential
          ? {
              id: read.credential.id,
              hasKey: read.credential.hasKey,
              baseUrl: read.credential.baseUrl,
            }
          : undefined,
      });
      if (!input) return { asked, models: [], error: "" };
      const { models, modelLabels } = await rpc(store, "models/probeOpenAiCompatible", input, {
        timeout: CONNECT_TIMEOUT_MS,
      });
      return {
        asked,
        models: models.map((key) => ({ key, title: compatibleModelLabel(modelLabels, key) })),
        error: "",
      };
    } catch (error) {
      rethrowBake(error);
      const message =
        error instanceof ApiError || error instanceof Refusal
          ? error.message
          : "Could not reach this model server";
      return {
        asked,
        models: [],
        error: connectionError(
          message,
          apiKey,
          includesHeaders,
          "Could not discover models through this connection.",
        ),
      };
    }
  },

  refreshConnectionModels: async ([credentialId], store) => {
    let notice = "";
    const result = await reply(async () => {
      const credentials = await rpc(store, "models/credentials", undefined);
      const credential = credentials.find((entry) => entry.id === credentialId);
      if (!credential?.canRefreshModels) throw new Refusal("This connection is gone.");
      const { affectedNames } = await rpc(
        store,
        "models/refreshCliModels",
        { provider: credential.provider, credentialId, scope: SCOPE },
        { timeout: CONNECT_TIMEOUT_MS },
      );
      notice = englishModelRefreshNotice(affectedNames);
    });
    return { ...result, notice };
  },

  connectModel: async (
    [
      key,
      credentialId,
      apiKey,
      modelId,
      baseUrl,
      accountId,
      gatewayId,
      projectId,
      region,
      retention,
      protocol,
      replaceHeaders,
      rows,
      editedEnabledModels,
      enabledModelIds,
    ],
    store,
  ) => {
    let saved = credentialId;
    const headerRows = replaceHeaders ? rows : null;
    const result = await reply(async () => {
      const read = await setup(store, key, credentialId);
      const { me, credentials, credential, provider } = read;
      const compatible = provider === OPENAI_COMPATIBLE_PROVIDER_ID;
      const { fields, selected } = formState(read, compatible ? "" : modelId);
      if (!selected) throw new Refusal("This provider is no longer offered.");
      const { preset, apiProtocol } = compatibleEndpoint(
        read,
        fields.apiProtocol,
        baseUrl,
        protocol,
      );
      if (
        compatible &&
        !compatibleConnectionReady({
          apiKey,
          baseUrl,
          modelId,
          headerRows,
          credential,
          keyRequired: Boolean(preset),
        })
      )
        throw new Refusal(
          headerRows === null ? "Paste an API key." : "Check the custom headers and API key.",
        );
      const connect = modelConnectRequest({
        form: {
          ...fields,
          apiProtocol,
          apiKey,
          modelId,
          baseUrl,
          accountId,
          gatewayId,
          ...(fields.projectId !== undefined ? { projectId, region } : {}),
          ...(fields.zeroDataRetention !== undefined ? { zeroDataRetention: retention } : {}),
          enabledModelIds: compatible
            ? editedEnabledModels
              ? enabledModelIds
              : savedCompatibleModelIds(credential, baseUrl)
            : [],
          headerRows,
        },
        selected,
        credential,
        credentialId: credential?.id ?? null,
        makeDefault: {
          makeDefault: isFirstModelConnection(SCOPE, me.needsModel, credentials.length),
          scope: SCOPE,
        },
      });
      if (connect.status === "incomplete")
        throw new Refusal(
          compatible ? "Enter the server address and a model." : "Paste an API key.",
        );
      try {
        saved = (await rpc(store, "models/connect", connect.input, { timeout: CONNECT_TIMEOUT_MS }))
          .id;
      } catch (error) {
        rethrowBake(error);
        if (!(error instanceof ApiError || error instanceof Refusal)) throw error;
        throw new Refusal(
          connectionError(
            error.message,
            apiKey,
            usesHeaders(headerRows, credential, baseUrl),
            "Could not verify this model connection.",
          ),
        );
      }
    });
    return { ...result, credentialId: saved, ended: false, loginId: "" };
  },

  beginModelSignIn: async ([key, credentialId], store) => {
    let started = { loginId: "", mode: "", url: "", userCode: "", expires: 0 };
    const result = await reply(async () => {
      const read = await setup(store, key, credentialId);
      const { me, credentials, credential, provider } = read;
      const { fields, selected } = formState(read);
      if (!selected) throw new Refusal("This provider is no longer offered.");
      const begun = await rpc(store, "models/beginOAuth", {
        provider,
        modelId: selected.id,
        thinkingLevel: clampCatalogThinkingLevel(
          fields.thinkingLevel,
          selected.thinkingLevels,
        ) as ThinkingLevel | null,
        makeDefault: isFirstModelConnection(SCOPE, me.needsModel, credentials.length),
        scope: SCOPE,
        label: selected.providerName ?? provider,
        credentialId: credential?.id ?? null,
        codePage: true,
      });
      started = {
        loginId: begun.loginId,
        mode: begun.mode,
        url: begun.verificationUri,
        userCode: begun.mode === "device-code" ? begun.userCode : "",
        expires: begun.expiresInSeconds,
      };
    });
    return { ...started, ...result };
  },

  // Sends the pasted code, if any, waits for the provider to finish, and saves the connection.
  // `ended` is a sign-in the server has stopped, so its code can no longer be sent.
  finishModelSignIn: async ([loginId, code, expires], store) => {
    let saved = "";
    let ended = false;
    let submitted = code === "";
    const attempt = new AbortController();
    signIns.set(loginId, attempt);
    const result = await reply(async () => {
      try {
        if (code) await rpc(store, "models/submitOAuthCode", { loginId, code });
        submitted = true;
        await waitForModelOAuthCompletion(() => rpc(store, "models/completeOAuth", { loginId }), {
          expiresInSeconds: expires,
          signal: attempt.signal,
        });
        if (attempt.signal.aborted) return;
        saved = await finishSignIn(store, loginId);
      } catch (error) {
        rethrowBake(error);
        if (attempt.signal.aborted) return;
        // A refused code can be pasted again; any later failure ends the sign-in.
        if (submitted) {
          ended = true;
          await cancelSignIn(store, loginId, "interrupted");
        }
        if (error instanceof ApiError || error instanceof Refusal) throw error;
        throw new Refusal(error instanceof Error ? error.message : "Could not finish sign-in");
      } finally {
        if (signIns.get(loginId) === attempt) signIns.delete(loginId);
      }
    });
    return { ...result, credentialId: saved, ended, loginId };
  },

  cancelModelSignIn: ([loginId], store) =>
    reply(async () => {
      signIns.get(loginId)?.abort();
      await cancelSignIn(store, loginId, "cancelled");
    }),
};
