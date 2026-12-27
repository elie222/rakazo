import type { ModelApiProtocol, ModelHeaderRow, RpcInput, RpcOutput } from "@rakazo/contracts";
import {
  ModelHeaderRowsSchema,
  modelHeadersInput,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  ORGANIZATION_MODEL_API_KEY_MIN_LENGTH,
  OrganizationModelConnectInputSchema,
} from "@rakazo/contracts";
import {
  compatibleModelRows,
  compatibleServerUrlInput,
  modelConnectionFormSecrets,
  offersFoundModels,
  sameCompatibleModelEndpoint,
  sanitizeModelConnectionError,
} from "@rakazo/core";
import { useState } from "react";
import { useCompatibleModelDiscovery } from "../use-compatible-model-discovery.js";

const emptyDraft = {
  provider: "",
  modelId: "",
  manual: false,
  label: "",
  baseUrl: "",
  apiProtocol: "chat-completions" as ModelApiProtocol,
  apiKey: "",
  headerRows: [] as ModelHeaderRow[],
};

function endpoint({ baseUrl, apiProtocol }: typeof emptyDraft) {
  return compatibleServerUrlInput(baseUrl, baseUrl, apiProtocol);
}

type Probe = "models/probeOpenAiCompatible";

export function useOrganizationModelDraft(
  probe: (input: RpcInput<Probe>) => Promise<RpcOutput<Probe>>,
  discoveryError: (error: unknown) => string,
) {
  const [draft, setDraft] = useState(emptyDraft);
  const { provider, modelId, label, apiKey, apiProtocol, headerRows } = draft;
  const compatible = provider === OPENAI_COMPATIBLE_PROVIDER_ID;
  const completedRows = headerRows.filter((row) => row.name && row.value);
  const headerError = !ModelHeaderRowsSchema.safeParse(completedRows).success;
  const validHeaders = !headerError && completedRows.length === headerRows.length;
  const input = {
    provider,
    modelId,
    label,
    apiKey,
    baseUrl: compatible ? endpoint(draft) : undefined,
    apiProtocol: compatible ? apiProtocol : undefined,
    headers:
      compatible && validHeaders && headerRows.length ? modelHeadersInput(headerRows) : undefined,
  };
  const valid =
    Boolean(provider) &&
    validHeaders &&
    OrganizationModelConnectInputSchema.safeParse(input).success;
  const {
    probeModels: found,
    probeLabels,
    probing,
    probeError,
    discoverModels,
  } = useCompatibleModelDiscovery(
    input.baseUrl && validHeaders && apiKey.trim().length >= ORGANIZATION_MODEL_API_KEY_MIN_LENGTH
      ? { baseUrl: input.baseUrl, apiKey, apiProtocol, headerRows }
      : null,
    {
      enabledModelIds: [],
      request: (request) => probe({ ...request, scope: "organization" }),
      errorMessage: (error) =>
        sanitizeModelConnectionError(discoveryError(error), modelConnectionFormSecrets(draft)),
    },
  );
  const probeModels = compatibleModelRows([], [], found);

  function update(change: Partial<typeof emptyDraft>) {
    setDraft((current) => {
      const next = { ...current, ...change };
      if (next.provider !== current.provider) {
        return {
          ...emptyDraft,
          provider: next.provider,
          label: current.label,
          modelId: current.modelId,
        };
      }
      // Changing the protocol can also change the destination of a pasted Messages URL.
      if (
        current.baseUrl.trim() &&
        !sameCompatibleModelEndpoint(endpoint(current), endpoint(next))
      ) {
        next.apiKey = "";
        next.headerRows = [];
        next.manual = false;
      }
      return next;
    });
  }

  return {
    draft,
    compatible,
    probeModels,
    probeLabels,
    probing,
    probeError,
    discoverModels,
    showPicker: offersFoundModels(probeModels, modelId, draft.manual),
    pickModel: (id: string) => update({ modelId: id, manual: !id }),
    input: valid ? input : null,
    shortKey: apiKey.length > 0 && apiKey.trim().length < ORGANIZATION_MODEL_API_KEY_MIN_LENGTH,
    headerError,
    update,
    reset: () => setDraft(emptyDraft),
  };
}
