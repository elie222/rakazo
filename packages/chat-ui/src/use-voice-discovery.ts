import type {
  RpcInput,
  RpcOutput,
  VoiceConnectionDraft,
  VoiceCredential,
  VoiceInfo,
} from "@rakazo/contracts";
import { savedCompatibleEndpointMatches } from "@rakazo/contracts";
import {
  compatibleModelDiscovery,
  MODEL_DISCOVERY_DELAY_MS,
  offersFoundModels,
  sameCompatibleModelEndpoint,
} from "@rakazo/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTimeout } from "./hooks.js";
import { useCompatibleModelDiscovery } from "./use-compatible-model-discovery.js";

export type { VoiceTranscriptionFieldsProps } from "./use-voice-server-draft.js";
export { useVoiceServerDraft } from "./use-voice-server-draft.js";

type Request = (input: RpcInput<"voice/discover">) => Promise<RpcOutput<"voice/discover">>;

function useEndpointModels(
  list: "speech" | "transcription",
  baseUrl: string,
  apiKey: string,
  credentialId: string | undefined,
  request: Request,
  disconnected: boolean,
) {
  const draft = useMemo(
    () =>
      baseUrl
        ? {
            baseUrl,
            apiKey,
            apiProtocol: "chat-completions" as const,
            headerRows: null,
          }
        : null,
    [baseUrl, apiKey],
  );
  const { resetOpenAiCompatibleProbe, probeModels } = useCompatibleModelDiscovery(
    disconnected ? null : draft,
    {
      request: ({ baseUrl, apiKey }) => request({ list, baseUrl, apiKey, credentialId }),
      errorMessage: () => "",
    },
  );
  // Invalidate as soon as an edit happens, before the next debounced request.
  useEffect(() => resetOpenAiCompatibleProbe(), [resetOpenAiCompatibleProbe, draft, credentialId]);
  return probeModels;
}

/** Draft keys go directly to the RPC, never through a query key or result cache. */
export function useVoiceDiscovery(
  draft: VoiceConnectionDraft | null,
  credential: VoiceCredential | undefined,
  request: Request,
  models: boolean,
) {
  const disconnected = Boolean(credential?.disconnected);
  const baseUrl = draft?.baseUrl.trim() ?? "";
  const sttBaseUrl = draft?.sttBaseUrl.trim() ?? "";
  const apiKey = draft?.apiKey.trim() ?? "";
  const ttsModel = draft?.ttsModel.trim() ?? "";
  const sameSpeech = savedCompatibleEndpointMatches(baseUrl, credential?.endpoint);
  const speechId = sameSpeech ? credential?.id : undefined;
  const speech = useEndpointModels(
    "speech",
    models ? baseUrl : "",
    apiKey,
    speechId,
    request,
    disconnected,
  );
  const transcription = useEndpointModels(
    "transcription",
    models ? sttBaseUrl : "",
    draft?.sttApiKey.trim() ?? "",
    savedCompatibleEndpointMatches(sttBaseUrl, credential?.sttEndpoint)
      ? credential?.id
      : undefined,
    request,
    disconnected,
  );

  const query = useMemo(() => {
    const endpoint = compatibleModelDiscovery({
      baseUrl,
      apiKey,
      apiProtocol: "chat-completions",
      headerRows: null,
    });
    if (!endpoint) return null;
    return { baseUrl: endpoint.baseUrl, apiKey: endpoint.apiKey, credentialId: speechId, ttsModel };
  }, [baseUrl, apiKey, speechId, ttsModel]);
  const current = useRef(query);
  const [result, setResult] = useState<{ query: typeof query; voices: VoiceInfo[] }>();
  useEffect(() => {
    current.current = query;
    return () => {
      current.current = null;
    };
  }, [query]);
  useTimeout(
    () => {
      if (!query) return;
      void request({ list: "voices", ...query }).then(
        ({ voices }) => {
          if (current.current === query) setResult({ query, voices });
        },
        () => {
          if (current.current === query) setResult(undefined);
        },
      );
    },
    query && !disconnected ? MODEL_DISCOVERY_DELAY_MS : null,
    query,
  );
  const sameModel = sameSpeech && ttsModel === (credential?.ttsModel ?? "");
  return {
    speechModels: speech,
    transcriptionModels: sttBaseUrl ? transcription : speech,
    voices: result?.query === query ? result.voices : [],
    savedSpeech: !disconnected && sameModel && !apiKey,
  };
}

export type VoiceChoiceField = {
  kind: "speech" | "transcription" | "voice";
  endpoint: string;
  choices: string[] | VoiceInfo[];
  value: string;
  disabled?: boolean;
  onChange: (value: string) => void;
  onCommit?: (value: string) => void;
};

/** Keep manual entry available even on a server that only lists some of its ids. */
export function useVoiceChoice(field: VoiceChoiceField) {
  const { endpoint, value, choices, onChange, onCommit } = field;
  const typed = useRef(false);
  const [typingAt, setTypingAt] = useState<string | null>(null);
  const typing = typingAt !== null && sameCompatibleModelEndpoint(typingAt, endpoint);
  const options = choices.map((choice) =>
    typeof choice === "string"
      ? { value: choice, label: choice }
      : {
          value: choice.id,
          label: choice.description ? `${choice.label} (${choice.description})` : choice.label,
        },
  );
  const ids = options.map((option) => option.value);
  let other = "__rakazo_custom_id__";
  while (ids.includes(other)) other += "_";
  const listed = offersFoundModels(ids, value, typing);
  return {
    options,
    other,
    listed,
    selected: listed ? value : other,
    type(next: string) {
      typed.current = true;
      setTypingAt(endpoint);
      onChange(next);
    },
    choose(next: string) {
      typed.current = false;
      setTypingAt(next === other ? endpoint : null);
      if (next !== other) (onCommit ?? onChange)(next);
    },
    commit() {
      // A recovered saved voice is only a suggestion until the user edits it.
      if (!typed.current) return;
      typed.current = false;
      if (value.trim()) onCommit?.(value.trim());
    },
  };
}
