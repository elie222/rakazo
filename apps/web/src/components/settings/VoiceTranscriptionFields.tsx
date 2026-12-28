import { Trans, useLingui } from "@lingui/react/macro";
import type { VoiceCredential, VoiceDraftField } from "@rakazo/contracts";
import {
  DEFAULT_COMPATIBLE_STT_MODEL,
  MAX_TRANSCRIPTION_VOCABULARY_LENGTH,
  savedVoiceTranscriptionVocabulary,
} from "@rakazo/contracts";
import { Field, FieldLabel, Input } from "@rakazo/ui-web";
import { useId } from "react";

export function VoiceTranscriptionFields({
  credential,
  baseUrl,
  sttModel,
  sttBaseUrl,
  sttApiKey,
  transcriptionVocabulary,
  showVocabulary,
  onEdit,
  onSttModelChange,
  onTranscriptionVocabularyChange,
  onSttBaseUrlChange,
  onSttApiKeyChange,
}: {
  credential: VoiceCredential | undefined;
  baseUrl: string;
  sttModel: string;
  sttBaseUrl: string;
  sttApiKey: string;
  transcriptionVocabulary: string | undefined;
  showVocabulary: boolean;
  onEdit: (field: VoiceDraftField) => void;
  onSttModelChange: (value: string) => void;
  onTranscriptionVocabularyChange: (value: string) => void;
  onSttBaseUrlChange: (value: string) => void;
  onSttApiKeyChange: (value: string) => void;
}) {
  const { t } = useLingui();
  const sttModelId = useId();
  const transcriptionVocabularyId = useId();
  const sttBaseUrlId = useId();
  const sttApiKeyId = useId();

  return (
    <>
      <Field className="mt-5">
        <FieldLabel htmlFor={sttModelId}>
          <Trans>Transcription model</Trans>
        </FieldLabel>
        <Input
          id={sttModelId}
          autoComplete="off"
          spellCheck={false}
          value={sttModel}
          maxLength={200}
          onChange={(event) => {
            onEdit("sttModel");
            onSttModelChange(event.target.value);
          }}
          placeholder={DEFAULT_COMPATIBLE_STT_MODEL}
        />
      </Field>
      {showVocabulary ? (
        <Field className="mt-5">
          <FieldLabel htmlFor={transcriptionVocabularyId}>
            <Trans>Transcription vocabulary</Trans>
          </FieldLabel>
          <Input
            id={transcriptionVocabularyId}
            autoComplete="off"
            spellCheck={false}
            maxLength={MAX_TRANSCRIPTION_VOCABULARY_LENGTH}
            placeholder={t`Names and terms (optional)`}
            value={
              transcriptionVocabulary ??
              savedVoiceTranscriptionVocabulary(credential, baseUrl, sttBaseUrl)
            }
            onChange={(event) => {
              onEdit("transcriptionVocabulary");
              onEdit("baseUrl");
              onEdit("sttBaseUrl");
              onTranscriptionVocabularyChange(event.target.value);
            }}
          />
        </Field>
      ) : null}
      <Field className="mt-5">
        <FieldLabel htmlFor={sttBaseUrlId}>
          <Trans>Transcription server URL</Trans>
        </FieldLabel>
        <Input
          id={sttBaseUrlId}
          type="url"
          autoComplete="off"
          spellCheck={false}
          value={sttBaseUrl}
          onChange={(event) => {
            onEdit("sttBaseUrl");
            onSttBaseUrlChange(event.target.value);
          }}
          placeholder={baseUrl.trim() || "http://192.168.1.10:8880/v1"}
        />
      </Field>
      {sttBaseUrl.trim() ? (
        <Field className="mt-5">
          <FieldLabel htmlFor={sttApiKeyId}>
            <Trans>Transcription API key</Trans>
          </FieldLabel>
          <Input
            id={sttApiKeyId}
            type="password"
            autoComplete="new-password"
            value={sttApiKey}
            onChange={(event) => {
              // The key belongs to this address, so a refresh must not swap it.
              onEdit("sttBaseUrl");
              onSttApiKeyChange(event.target.value);
            }}
            placeholder={t`Optional`}
          />
        </Field>
      ) : null}
    </>
  );
}
