import type { ModelProbeResult } from "@rakazo/core";
import {
  compatibleModelDiscovery,
  createModelProbe,
  discoveredModelLabels,
  initialModelProbeState,
  MODEL_DISCOVERY_DELAY_MS,
  sameCompatibleModelEndpoint,
} from "@rakazo/core";
import { useCallback, useEffect, useState } from "react";
import { useTimeout } from "./hooks.js";

type DiscoveryDraft = Parameters<typeof compatibleModelDiscovery>[0];
type DiscoveryRequest = NonNullable<ReturnType<typeof compatibleModelDiscovery>>;

/** Runs discovery for the current endpoint, including when the form reloads its draft. */
export function useCompatibleModelDiscovery(
  draft: DiscoveryDraft | null,
  options: {
    enabledModelIds: readonly string[];
    request: (input: DiscoveryRequest) => Promise<ModelProbeResult>;
    onModels?: (models: string[]) => void;
    errorMessage: (error: unknown) => string;
  },
) {
  const [{ models: probeModels, modelLabels, baseUrl, probing }, setProbe] =
    useState(initialModelProbeState);
  const [modelProbe] = useState(() => createModelProbe(setProbe));
  const [probeError, setProbeError] = useState<string | null>(null);
  const [resetRevision, setResetRevision] = useState(0);
  const discovery = draft && compatibleModelDiscovery(draft);

  function discoverModels() {
    if (!discovery) return;
    setProbeError(null);
    void modelProbe.probe({
      baseUrl: discovery.baseUrl,
      apiKey: discovery.apiKey ?? "",
      request: () => options.request(discovery),
      onSuccess: (models) => options.onModels?.(models),
      onError: (err) => setProbeError(options.errorMessage(err)),
    });
  }

  const resetOpenAiCompatibleProbe = useCallback(() => {
    modelProbe.reset();
    setProbeError(null);
    setResetRevision((revision) => revision + 1);
  }, [modelProbe]);

  const requestKey = JSON.stringify([resetRevision, draft?.credential?.id, discovery]);
  useEffect(() => {
    modelProbe.reset();
    setProbeError(null);
    return modelProbe.invalidate;
  }, [modelProbe, requestKey]);
  useTimeout(
    discoverModels,
    discovery ? (draft?.preset?.publicModels ? 0 : MODEL_DISCOVERY_DELAY_MS) : null,
    requestKey,
  );

  const saved = draft?.credential;
  const sameEndpoint =
    draft && saved?.baseUrl && sameCompatibleModelEndpoint(saved.baseUrl, draft.baseUrl);
  // Only the server can compare replacement secrets. Hide saved names until it confirms them.
  const savedLabels =
    sameEndpoint &&
    !draft.apiKey.trim() &&
    draft.headerRows === null &&
    (saved.apiProtocol ?? "chat-completions") === draft.apiProtocol
      ? saved.modelLabels
      : undefined;
  let labels = savedLabels;
  if (draft && baseUrl && sameCompatibleModelEndpoint(baseUrl, draft.baseUrl)) {
    const retained = { ...savedLabels, ...(savedLabels && saved?.originalModelNames) };
    // Public presets probe anonymously, so saved authenticated names still take priority.
    const preferSaved = draft.preset?.publicModels && saved?.hasKey;
    labels = discoveredModelLabels(
      [
        ...(sameEndpoint ? (saved.enabledModelIds ?? []) : []),
        ...options.enabledModelIds,
        ...Object.keys(retained),
        ...probeModels,
      ],
      retained,
      probeModels,
      modelLabels,
      preferSaved,
    );
  }

  return {
    probeLabels: labels,
    discoverModels,
    modelProbe,
    probeError,
    probeModels,
    probing,
    resetOpenAiCompatibleProbe,
  };
}
