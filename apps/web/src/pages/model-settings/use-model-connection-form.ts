import { useLingui } from "@lingui/react/macro";
import { useCompatibleModelDiscovery } from "@rakazo/chat-ui/model-discovery";
import { useModelConnectionFields } from "@rakazo/chat-ui/model-fields";
import type { ModelApiProtocol, ModelCredential } from "@rakazo/contracts";
import {
  compatibleEndpointPresets,
  matchCompatibleEndpointPreset,
  modelRoutingForm,
  OPENAI_COMPATIBLE_PROVIDER_ID,
} from "@rakazo/contracts";
import type { ConnectionFormFields } from "@rakazo/core";
import {
  compatibleServerUrlInput,
  deadlineSignal,
  modelConnectionFormSecrets,
  pickCliModelId,
  sameCompatibleModelEndpoint,
  sanitizeModelConnectionError,
  savedCompatibleModelIds,
} from "@rakazo/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ModelCatalogEntry } from "../../lib/models/model-auth";
import type { RpcClient } from "../../lib/query/rpc";
import { errorText } from "../../lib/query/user-error";

/**
 * The fields and model discovery shared by the web connection forms.
 * `credential` is the saved connection being edited, if any; the caller owns saving.
 */
export function useModelConnectionForm({
  rpc,
  catalog,
  credential,
  onModelsFound,
}: {
  rpc: RpcClient;
  catalog: readonly ModelCatalogEntry[];
  credential?: ModelCredential;
  /** Runs after a current probe lists the endpoint's models, with the id typed before it. */
  onModelsFound?: (models: string[], typedModelId: string) => void;
}) {
  const { t } = useLingui();
  const [provider, setProvider] = useState("");
  const [modelId, setModelId] = useState("");
  const modelIdRef = useRef(modelId);
  // The server URL the user chose to type a model id for, so found models are not offered there.
  const [typingAt, setTypingAt] = useState<string | null>(null);
  modelIdRef.current = modelId;
  const { setBaseUrl, setApiProtocol, ...fields } = useModelConnectionFields(credential);
  const {
    enabledModelIds,
    setEnabledModelIds,
    apiKey,
    setApiKey,
    accountId,
    gatewayId,
    projectId,
    region,
    baseUrl,
    apiProtocol,
    headerRows,
    setHeaderRows,
    applyFields,
  } = fields;
  const [presetBaseUrl, setPresetBaseUrl] = useState<string>();
  const [error, setError] = useState<string | null>(null);
  const modelsForProvider = useMemo(
    () => catalog.filter((entry) => entry.provider === provider),
    [catalog, provider],
  );
  const selected = modelsForProvider.find((entry) => entry.id === modelId) ?? modelsForProvider[0];
  const isOpenAiCompatible = provider === OPENAI_COMPATIBLE_PROVIDER_ID;
  const isCli = selected?.auth === "cli";
  const [cliModels, setCliModels] = useState<Array<{ id: string; label: string }>>([]);
  const [cliProbing, setCliProbing] = useState(false);
  const [cliProbeError, setCliProbeError] = useState<string | null>(null);
  const [cliProbeGeneration, setCliProbeGeneration] = useState(0);
  const cliProbeRevisionRef = useRef(0);
  const cliProbeAbortRef = useRef<AbortController | null>(null);
  const probeCli = useCallback(
    async (targetProvider = provider) => {
      if (!targetProvider) return;
      cliProbeAbortRef.current?.abort();
      const controller = new AbortController();
      cliProbeAbortRef.current = controller;
      const signal = deadlineSignal(25_000, controller.signal);
      const revision = ++cliProbeRevisionRef.current;
      setCliProbing(true);
      setCliProbeError(null);
      try {
        const result = await rpc.models.probeCli({ provider: targetProvider }, { signal });
        if (revision !== cliProbeRevisionRef.current) return;
        setCliModels(result.models);
        const ids = result.models.map((entry) => entry.id);
        setEnabledModelIds(ids);
        setModelId(pickCliModelId(ids, modelIdRef.current, result.defaultModelId));
      } catch (err) {
        if (revision !== cliProbeRevisionRef.current) return;
        setCliModels([]);
        setCliProbeError(errorText(err, t`Could not verify local CLI`));
      } finally {
        if (cliProbeAbortRef.current === controller) cliProbeAbortRef.current = null;
        if (revision === cliProbeRevisionRef.current) setCliProbing(false);
      }
    },
    [provider, rpc, t],
  );
  useEffect(() => {
    if (!isCli || !provider) return;
    void probeCli(provider);
    return () => {
      cliProbeAbortRef.current?.abort();
      cliProbeAbortRef.current = null;
      cliProbeRevisionRef.current += 1;
    };
  }, [isCli, provider, cliProbeGeneration, probeCli]);
  // The catalog names the IDs a provider needs besides its key.
  const { needsRouting, needsGateway, needsProject, routingReady } = modelRoutingForm(
    selected?.routingFields,
    {
      accountId,
      gatewayId,
      projectId,
      region,
    },
    credential,
  );

  /** Points the form at another provider's connection, clearing the key and any results. */
  function openConnection(
    nextProvider: string,
    nextModelId: string,
    fields: ConnectionFormFields,
    nextPresetBaseUrl?: string,
  ) {
    setProvider(nextProvider);
    setPresetBaseUrl(nextPresetBaseUrl);
    setModelId(nextModelId);
    setTypingAt(null);
    applyFields(fields);
    setApiKey("");
    setHeaderRows(null);
    resetOpenAiCompatibleProbe();
    cliProbeAbortRef.current?.abort();
    cliProbeAbortRef.current = null;
    cliProbeRevisionRef.current += 1;
    setCliModels([]);
    setCliProbing(false);
    setCliProbeError(null);
    setCliProbeGeneration((generation) => generation + 1);
    setError(null);
  }

  function updateBaseUrl(raw: string, protocol = apiProtocol) {
    const nextBaseUrl = compatibleServerUrlInput(raw, baseUrl, protocol, credential?.baseUrl);
    setBaseUrl(nextBaseUrl);
    if (sameCompatibleModelEndpoint(baseUrl, nextBaseUrl)) return;
    fields.setSessionAffinity(undefined);
    // A typed key belongs to the endpoint it was entered for.
    if (baseUrl.trim()) setApiKey("");
    setHeaderRows(null);
    // A new endpoint starts with no ticks; the saved endpoint gets its saved list back.
    setEnabledModelIds(savedCompatibleModelIds(credential, nextBaseUrl));
    resetOpenAiCompatibleProbe();
    setError(null);
  }

  function updateApiKey(nextApiKey: string) {
    setApiKey(nextApiKey);
    setError(null);
    if (!matchedEndpoint?.publicModels && nextApiKey.trim() !== apiKey.trim()) {
      resetOpenAiCompatibleProbe();
    }
  }

  function updateApiProtocol(nextProtocol: ModelApiProtocol) {
    updateBaseUrl(baseUrl, nextProtocol);
    setApiProtocol(nextProtocol);
    resetOpenAiCompatibleProbe();
  }

  /** A failed connection's message, without the credentials this form holds. */
  function connectionErrorText(err: unknown, fallback: string): string {
    return sanitizeModelConnectionError(
      errorText(err, fallback),
      modelConnectionFormSecrets({ apiKey, headerRows }),
    );
  }

  const endpointPresets = useMemo(() => compatibleEndpointPresets(catalog), [catalog]);
  const endpointPreset = isOpenAiCompatible
    ? matchCompatibleEndpointPreset(endpointPresets, presetBaseUrl ?? credential?.baseUrl)
    : undefined;
  const matchedEndpoint = isOpenAiCompatible
    ? matchCompatibleEndpointPreset(endpointPresets, baseUrl)
    : undefined;
  const compatibleKeyRequired = Boolean(matchedEndpoint);
  const discovery = useCompatibleModelDiscovery(
    isOpenAiCompatible
      ? { baseUrl, apiKey, apiProtocol, headerRows, preset: matchedEndpoint, credential }
      : null,
    {
      enabledModelIds,
      request: (input) => rpc.models.probeOpenAiCompatible(input),
      onModels: (models) => onModelsFound?.(models, modelIdRef.current.trim()),
      errorMessage: (err) => connectionErrorText(err, t`Could not reach this model server`),
    },
  );
  const { resetOpenAiCompatibleProbe } = discovery;

  return {
    ...fields,
    typingAt,
    setTypingAt,
    compatibleKeyRequired,
    connectionErrorText,
    ...discovery,
    routingReady,
    endpointPreset,
    endpointPresets,
    error,
    needsRouting,
    needsGateway,
    needsProject,
    isCli,
    cliModels,
    cliProbing,
    cliProbeError,
    probeCli,
    isOpenAiCompatible,
    modelId,
    modelsForProvider,
    openConnection,
    provider,
    selected,
    setError,
    setModelId,
    setProvider,
    updateApiKey,
    updateApiProtocol,
    updateBaseUrl,
  };
}
