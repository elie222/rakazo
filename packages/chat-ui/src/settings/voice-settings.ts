import type {
  VoiceCatalogEntry,
  VoiceCredential,
  VoiceDraftField,
  VoiceInfo,
} from "@rakazo/contracts";
import { OPENAI_COMPATIBLE_PROVIDER_ID, remainingVoiceDraftEdits } from "@rakazo/contracts";
import { useCallback, useMemo, useRef, useState } from "react";

export function useVoiceDraft(credential?: VoiceCredential) {
  const edited = useRef(new Set<VoiceDraftField>());
  const [apiKey, setApiKey] = useState("");
  const [speechModel, setSpeechModel] = useState(credential?.speechModel ?? "");
  const [baseUrl, setBaseUrl] = useState(credential?.endpoint ?? "");
  const [ttsModel, setTtsModel] = useState(credential?.ttsModel ?? "");
  const [transcriptionEnabled, setTranscriptionEnabled] = useState(credential?.transcribe ?? true);
  const [transcriptionVocabulary, setTranscriptionVocabulary] = useState<string>();
  const [sttModel, setSttModel] = useState(credential?.sttModel ?? "");
  const [sttBaseUrl, setSttBaseUrl] = useState(credential?.sttEndpoint ?? "");
  const [sttApiKey, setSttApiKey] = useState("");
  // The connection fields as last rendered, read when a connect finishes.
  const draft = {
    speechModel,
    baseUrl,
    ttsModel,
    transcriptionEnabled,
    sttModel,
    transcriptionVocabulary,
    sttBaseUrl,
    apiKey,
    sttApiKey,
  };
  const connection = useRef(draft);
  connection.current = draft;

  const restoreDraft = useCallback((cred?: VoiceCredential) => {
    if (!edited.current.has("speechModel")) setSpeechModel(cred?.speechModel ?? "");
    if (!edited.current.has("baseUrl")) setBaseUrl(cred?.endpoint ?? "");
    if (!edited.current.has("ttsModel")) setTtsModel(cred?.ttsModel ?? "");
    if (!edited.current.has("transcriptionEnabled"))
      setTranscriptionEnabled(cred?.transcribe ?? true);
    if (!edited.current.has("sttModel")) setSttModel(cred?.sttModel ?? "");
    if (!edited.current.has("transcriptionVocabulary")) setTranscriptionVocabulary(undefined);
    if (!edited.current.has("sttBaseUrl")) setSttBaseUrl(cred?.sttEndpoint ?? "");
  }, []);

  // A key typed during the request belongs to the next attempt.
  function settleDraft(modelCredentialId?: string) {
    if (!modelCredentialId) setApiKey((current) => (current === draft.apiKey ? "" : current));
    setSttApiKey((current) => (current === draft.sttApiKey ? "" : current));
    edited.current = remainingVoiceDraftEdits(edited.current, draft, connection.current);
  }

  return {
    draft,
    edited,
    restoreDraft,
    settleDraft,
    setApiKey,
    setSpeechModel,
    setBaseUrl,
    setTtsModel,
    setTranscriptionEnabled,
    setSttModel,
    setSttBaseUrl,
    setSttApiKey,
    setTranscriptionVocabulary,
  };
}

export function useVoiceChoices(voices: VoiceInfo[], provider: string, voiceId: string) {
  const [resolvedVoices, setResolvedVoices] = useState<Record<string, VoiceInfo>>({});
  const choices = useMemo(() => {
    if (!voiceId || voices.some((voice) => voice.id === voiceId)) return voices;
    const resolved = resolvedVoices[`${provider}:${voiceId}`];
    return [resolved ?? { id: voiceId, label: voiceId }, ...voices];
  }, [voices, voiceId, resolvedVoices, provider]);
  function rememberVoice(voice: VoiceInfo) {
    setResolvedVoices((current) => ({ ...current, [`${provider}:${voice.id}`]: voice }));
  }
  return { choices, rememberVoice };
}

export function useVoiceIdLookup({
  disabled,
  lookup,
  onConfirm,
  onError,
  errorMessage,
}: {
  disabled: boolean;
  lookup: (id: string) => Promise<VoiceInfo>;
  onConfirm: (voice: VoiceInfo) => Promise<boolean>;
  onError: (message: string | null) => void;
  errorMessage: (err: unknown) => string;
}) {
  const [open, setOpen] = useState(false);
  const [voiceIdInput, setVoiceIdInput] = useState("");
  const [checking, setChecking] = useState(false);
  const [found, setFound] = useState<VoiceInfo | null>(null);
  const requestRef = useRef(0);
  const busy = disabled || checking;

  async function lookupVoice() {
    const id = voiceIdInput.trim();
    if (!id || busy) return;
    const request = ++requestRef.current;
    onError(null);
    setFound(null);
    setChecking(true);
    try {
      const voice = await lookup(id);
      if (request === requestRef.current) setFound(voice);
    } catch (err) {
      if (request === requestRef.current) {
        onError(errorMessage(err));
      }
    } finally {
      if (request === requestRef.current) setChecking(false);
    }
  }

  async function confirmVoice() {
    if (!found || busy) return;
    if (await onConfirm(found)) {
      setFound(null);
      setVoiceIdInput("");
      setOpen(false);
    }
  }

  function changeVoiceId(value: string) {
    setVoiceIdInput(value);
    setFound(null);
  }
  return {
    open,
    setOpen,
    voiceIdInput,
    changeVoiceId,
    checking,
    found,
    busy,
    lookupVoice,
    confirmVoice,
  };
}

/** Keep the selected region when connected elsewhere, and prefer a saved region on first entry. */
export function voicePickers(
  catalog: VoiceCatalogEntry[],
  selected: string,
  credentials: Pick<VoiceCredential, "provider">[],
) {
  const connected = new Set(credentials.map((c) => c.provider));
  const groups = new Map<string, VoiceCatalogEntry[]>();
  for (const entry of catalog) {
    const key = entry.region?.group ?? entry.id;
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  }
  const regions: { value: string; label: string }[] = [];
  const providers = [...groups.values()].map((entries) => {
    const current = entries.find((entry) => entry.id === selected);
    const saved = entries.find((entry) => connected.has(entry.id));
    const choice = current ?? saved ?? entries[0]!;
    if (current && entries.length > 1) {
      for (const entry of entries)
        regions.push({ value: entry.id, label: entry.region?.label ?? entry.name });
    }
    return {
      value: choice.id,
      label: choice.region?.group ?? choice.name,
      connected: connected.has(choice.id),
    };
  });
  const hiddenSelfHosted =
    connected.has(OPENAI_COMPATIBLE_PROVIDER_ID) &&
    !catalog.some((entry) => entry.id === OPENAI_COMPATIBLE_PROVIDER_ID);
  return { providers, regions, hiddenSelfHosted };
}
