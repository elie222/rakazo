import type { CompatibleEndpointPreset, ModelApiProtocol, ModelHeaderRow } from "@rakazo/contracts";
import {
  distinctModelLabels,
  ModelHeaderRowsSchema,
  modelHeadersInput,
  normalizeOpenAiCompatibleBaseUrl,
  savedCompatibleEndpointMatches,
} from "@rakazo/contracts";

export const MODEL_DISCOVERY_DELAY_MS = 450;

/** A fresh result replaces even a removed name. Anonymous probes keep authenticated names. */
export function discoveredModelLabels(
  ids: readonly string[],
  saved: Record<string, string>,
  found: readonly string[],
  labels: Record<string, string> | undefined,
  preferSaved = false,
) {
  const retained = { ...saved };
  if (!preferSaved) {
    for (const id of found) delete retained[id];
  }
  return distinctModelLabels(ids, { ...labels, ...retained });
}

/**
 * Found models are offered with none chosen until the user picks one or chooses to type an id;
 * a typed id the server did not list keeps the text field.
 */
export function offersFoundModels(
  rows: readonly string[],
  modelId: string,
  typing: boolean,
): boolean {
  return rows.length > 0 && !typing && (!modelId || rows.includes(modelId));
}

export function isUnlistedCompatibleModel(
  modelId: string,
  models: readonly string[],
  protocol?: ModelApiProtocol,
): boolean {
  const id =
    protocol === "google-generative-ai" ? modelId.trim().replace(/^models\//, "") : modelId.trim();
  return Boolean(id && models.length && !models.includes(id));
}

/** A key can survive an edit only when it still targets the same endpoint. */
export function sameCompatibleModelEndpoint(previous: string, next: string): boolean {
  if (previous.trim() === next.trim()) return true;
  try {
    return savedCompatibleEndpointMatches(next, normalizeOpenAiCompatibleBaseUrl(previous));
  } catch {
    return false;
  }
}

/** The SDK appends /v1/messages. Keep the saved address literal when it is a gateway base. */
export function compatibleServerUrlInput(
  raw: string,
  previous: string,
  protocol: ModelApiProtocol,
  savedBaseUrl?: string,
): string {
  if (protocol !== "anthropic-messages") return raw;
  // Don't shorten a gateway prefix mid-keystroke. Blur submits the complete value again.
  if (
    Math.abs(raw.length - previous.length) === 1 &&
    (raw.startsWith(previous) || previous.startsWith(raw))
  )
    return raw;
  if (savedCompatibleEndpointMatches(raw, savedBaseUrl)) return raw;
  try {
    const url = new URL(raw);
    const path = url.pathname.replace(/\/v1\/messages\/*$/, "/v1");
    if (path === url.pathname) return raw;
    url.pathname = path;
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return raw;
  }
}

/** Once the endpoint has enough information, schedule discovery for this exact configuration. */
export function compatibleModelDiscovery(input: {
  baseUrl: string;
  apiKey: string;
  apiProtocol: ModelApiProtocol;
  headerRows: ModelHeaderRow[] | null;
  preset?: CompatibleEndpointPreset;
  credential?: {
    id: string;
    hasKey: boolean;
    baseUrl?: string;
    modelLabels?: Record<string, string>;
    originalModelNames?: Record<string, string>;
    enabledModelIds?: readonly string[];
    apiProtocol?: ModelApiProtocol;
  };
}) {
  const { preset, credential, headerRows, apiProtocol } = input;
  if (headerRows !== null && !ModelHeaderRowsSchema.safeParse(headerRows).success) return null;
  const apiKey = preset?.publicModels ? undefined : input.apiKey.trim() || undefined;
  const saved = savedCompatibleEndpointMatches(input.baseUrl, credential?.baseUrl)
    ? credential
    : undefined;
  if (preset && !preset.publicModels && !apiKey && !saved?.hasKey) return null;
  try {
    return {
      baseUrl: normalizeOpenAiCompatibleBaseUrl(input.baseUrl),
      apiKey,
      apiProtocol,
      headers: modelHeadersInput(headerRows),
      credentialId: preset?.publicModels ? undefined : saved?.id,
    };
  } catch {
    return null;
  }
}

export type ModelProbeResult = {
  models: string[];
  modelLabels?: Record<string, string>;
};

export type ModelProbeState = ModelProbeResult & {
  baseUrl: string | null;
  probing: boolean;
};

export const initialModelProbeState: ModelProbeState = {
  models: [],
  baseUrl: null,
  probing: false,
};

/** Keep only the latest probe, including when its connection changes or its screen closes. */
export function createModelProbe(onChange: (state: ModelProbeState) => void) {
  let revision = 0;
  return {
    invalidate() {
      revision += 1;
    },
    reset() {
      revision += 1;
      onChange(initialModelProbeState);
    },
    async probe(options: {
      baseUrl: string;
      apiKey: string;
      request: (input: { baseUrl: string; apiKey?: string }) => Promise<ModelProbeResult>;
      onSuccess: (models: string[]) => void;
      onError: (error: unknown) => void;
    }) {
      const baseUrl = options.baseUrl.trim();
      if (!baseUrl) return;
      const requestRevision = ++revision;
      onChange({ models: [], baseUrl: null, probing: true });
      try {
        const { models, modelLabels } = await options.request({
          baseUrl,
          apiKey: options.apiKey.trim() || undefined,
        });
        if (requestRevision !== revision) return;
        onChange({ models, ...(modelLabels ? { modelLabels } : {}), baseUrl, probing: false });
        options.onSuccess(models);
      } catch (error) {
        if (requestRevision !== revision) return;
        onChange(initialModelProbeState);
        options.onError(error);
      }
    },
  };
}
