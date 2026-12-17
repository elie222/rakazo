import type { VoiceCredential, VoiceDraftField } from "@rakazo/contracts";
import { sameCompatibleModelEndpoint } from "@rakazo/core";
import type { RefObject } from "react";
import { useCallback, useState } from "react";

export type VoiceTranscriptionFieldsProps = {
  server: ReturnType<typeof useVoiceServerDraft>;
  models: string[];
  credential?: VoiceCredential;
  showVocabulary: boolean;
};

/** Only a matching address can keep a typed key. A background read keeps unsaved edits. */
export function useVoiceServerDraft(
  initial: VoiceCredential | undefined,
  edited: RefObject<Set<VoiceDraftField>>,
  setApiKey: (value: string) => void,
  setVoiceId: (value: string) => void,
) {
  const [streaming, setStreaming] = useState(initial?.streaming ?? false);
  const [baseUrl, setBaseUrl] = useState(initial?.endpoint ?? "");
  const [ttsModel, setTtsModel] = useState(initial?.ttsModel ?? "");
  const [transcriptionVocabulary, setTranscriptionVocabulary] = useState<string>();
  const [sttModel, setSttModel] = useState(initial?.sttModel ?? "");
  const [sttBaseUrl, setSttBaseUrl] = useState(initial?.sttEndpoint ?? "");
  const [sttApiKey, setSttApiKey] = useState("");

  const loadServer = useCallback(
    (cred: VoiceCredential | undefined) => {
      const keep = edited.current;
      if (!keep.has("streaming")) setStreaming(cred?.streaming ?? false);
      if (!keep.has("baseUrl")) setBaseUrl(cred?.endpoint ?? "");
      if (!keep.has("ttsModel")) setTtsModel(cred?.ttsModel ?? "");
      if (!keep.has("sttModel")) setSttModel(cred?.sttModel ?? "");
      if (!keep.has("transcriptionVocabulary")) setTranscriptionVocabulary(undefined);
      if (!keep.has("sttBaseUrl")) setSttBaseUrl(cred?.sttEndpoint ?? "");
    },
    [edited],
  );

  return {
    fields: {
      streaming,
      baseUrl,
      ttsModel,
      transcriptionVocabulary,
      sttModel,
      sttBaseUrl,
      sttApiKey,
    },
    loadServer,
    setSttApiKey,
    changeSpeech(field: "ttsModel" | "baseUrl", next: string, savedVoice?: string) {
      edited.current.add(field);
      if (field === "baseUrl") {
        if (!sameCompatibleModelEndpoint(baseUrl, next)) setApiKey("");
        setBaseUrl(next);
      } else setTtsModel(next);
      edited.current.delete("voiceId");
      setVoiceId(savedVoice ?? "");
    },
    changeTranscriptionEndpoint(next: string) {
      edited.current.add("sttBaseUrl");
      if (!sameCompatibleModelEndpoint(sttBaseUrl, next)) setSttApiKey("");
      setSttBaseUrl(next);
    },
    changeTranscriptionKey(next: string) {
      edited.current.add("sttBaseUrl");
      setSttApiKey(next);
    },
    changeTranscriptionModel(next: string) {
      edited.current.add("sttModel");
      setSttModel(next);
    },
    changeVocabulary(next: string) {
      edited.current.add("transcriptionVocabulary");
      edited.current.add("baseUrl");
      edited.current.add("sttBaseUrl");
      setTranscriptionVocabulary(next);
    },
    changeStreaming(next: boolean) {
      edited.current.add("streaming");
      setStreaming(next);
    },
  };
}
