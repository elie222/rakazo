import type {
  VoiceCredential,
  VoiceDraftField,
  VoiceInfo,
  VoiceModelInfo,
} from "@rakazo/contracts";
import { OPENAI_COMPATIBLE_PROVIDER_ID, remainingVoiceDraftEdits } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

function speechConnection(credential?: VoiceCredential) {
  return credential?.provider === OPENAI_COMPATIBLE_PROVIDER_ID
    ? (credential.modelCredentialId ?? "")
    : "";
}

export function useVoiceDraft(credential?: VoiceCredential) {
  const edited = useRef(new Set<VoiceDraftField>());
  const [apiKey, setApiKey] = useState("");
  const [speechModel, setSpeechModel] = useState(credential?.speechModel ?? "");
  const [speechConnectionId, setSpeechConnectionId] = useState(speechConnection(credential));
  const [baseUrl, setBaseUrl] = useState(speechConnectionId ? "" : (credential?.endpoint ?? ""));
  const [ttsModel, setTtsModel] = useState(credential?.ttsModel ?? "");
  const [transcriptionEnabled, setTranscriptionEnabled] = useState(credential?.transcribe ?? true);
  const [transcriptionVocabulary, setTranscriptionVocabulary] = useState<string>();
  const [sttModel, setSttModel] = useState(credential?.sttModel ?? "");
  const [sttBaseUrl, setSttBaseUrl] = useState(credential?.sttEndpoint ?? "");
  const [sttApiKey, setSttApiKey] = useState("");
  // The connection fields as last rendered, read when a connect finishes.
  const draft = {
    speechConnectionId,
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
    if (!edited.current.has("speechConnectionId")) setSpeechConnectionId(speechConnection(cred));
    if (!edited.current.has("baseUrl"))
      setBaseUrl(speechConnection(cred) ? "" : (cred?.endpoint ?? ""));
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
    chooseSpeechConnection: (id: string) => {
      edited.current.add("speechConnectionId");
      setSpeechConnectionId(id);
    },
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

/**
 * The listed voices, with a saved voice missing from them first. `lookup` finds that voice's
 * name; it is asked once per voice, and a failure leaves the id as the label.
 */
export function useVoiceChoices(
  voices: VoiceInfo[],
  provider: string,
  voiceId: string,
  lookup?: () => Promise<VoiceInfo>,
) {
  const [resolvedVoices, setResolvedVoices] = useState<Record<string, VoiceInfo>>({});
  const lookedUp = useRef(new Set<string>());
  const key = `${provider}:${voiceId}`;
  const unnamed =
    Boolean(voiceId) &&
    voices.length > 0 &&
    !voices.some((voice) => voice.id === voiceId) &&
    !resolvedVoices[key];
  useEffect(() => {
    if (!lookup || !unnamed || lookedUp.current.has(key)) return;
    lookedUp.current.add(key);
    void bestEffort("look up the saved voice", lookup()).then((voice) => {
      if (voice) setResolvedVoices((current) => ({ ...current, [key]: voice }));
    });
  }, [lookup, unnamed, key]);
  const choices = useMemo(() => {
    if (!voiceId || voices.some((voice) => voice.id === voiceId)) return voices;
    const resolved = resolvedVoices[key];
    return [resolved ?? { id: voiceId, label: voiceId }, ...voices];
  }, [voices, voiceId, resolvedVoices, key]);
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

export const CUSTOM_CALL_MODEL = "__custom__";

/** Manages a call model picker that also accepts any custom model id. */
export function useVoiceCallModel(
  models: VoiceModelInfo[],
  value: string | null | undefined,
  onSave: (model: string) => void,
) {
  const isCustom = Boolean(value && !models.some((model) => model.id === value));
  const [customOpen, setCustomOpen] = useState(isCustom);
  const [draft, setDraft] = useState(isCustom ? (value ?? "") : "");

  useEffect(() => {
    if (isCustom) {
      setCustomOpen(true);
      setDraft(value ?? "");
    } else {
      setCustomOpen(false);
      setDraft("");
    }
  }, [isCustom, value]);

  function select(next: string) {
    if (next === CUSTOM_CALL_MODEL) {
      setCustomOpen(true);
      setDraft(isCustom ? (value ?? "") : "");
      return;
    }
    setCustomOpen(false);
    setDraft("");
    onSave(next);
  }

  function commitCustom() {
    const next = draft.trim();
    if (!next || next === (value ?? "")) return;
    onSave(next);
  }

  return {
    selected: customOpen ? CUSTOM_CALL_MODEL : (value ?? models[0]?.id ?? CUSTOM_CALL_MODEL),
    customOpen,
    draft,
    setDraft,
    select,
    commitCustom,
  };
}
