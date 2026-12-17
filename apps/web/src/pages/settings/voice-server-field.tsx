import { Trans, useLingui } from "@lingui/react/macro";
import type {
  VoiceChoiceField,
  VoiceTranscriptionFieldsProps,
} from "@rakazo/chat-ui/voice-discovery";
import { useVoiceChoice } from "@rakazo/chat-ui/voice-discovery";
import {
  DEFAULT_COMPATIBLE_STT_MODEL,
  DEFAULT_COMPATIBLE_TTS_MODEL,
  MAX_TRANSCRIPTION_VOCABULARY_LENGTH,
  savedVoiceTranscriptionVocabulary,
} from "@rakazo/contracts";
import { forgetVoiceServerText, voiceFieldText } from "@rakazo/i18n/voice";
import { Button, Field, FieldLabel, Input, OptionSelect, Switch } from "@rakazo/ui-web";
import type { ReactNode } from "react";
import { useId, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { isComposingKey } from "../shell/shell-shortcuts";

export function VoiceServerField(props: VoiceChoiceField & { sample?: ReactNode }) {
  const { value, disabled, kind, sample } = props;
  const id = useId();
  const picker = useVoiceChoice(props);
  const text = voiceFieldText(kind);
  const found = picker.options.length > 0;
  const placeholder =
    kind === "voice"
      ? text.manual
      : kind === "speech"
        ? DEFAULT_COMPATIBLE_TTS_MODEL
        : DEFAULT_COMPATIBLE_STT_MODEL;
  return (
    <Field className="mt-5">
      <FieldLabel htmlFor={id}>{text.label}</FieldLabel>
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1 space-y-2">
          {found ? (
            <OptionSelect
              id={id}
              disabled={disabled}
              value={picker.selected || null}
              placeholder={text.choose}
              options={[...picker.options, { value: picker.other, label: text.other }]}
              onValueChange={picker.choose}
            />
          ) : null}
          {picker.listed ? null : (
            <Input
              id={found ? undefined : id}
              aria-label={found ? text.manual : undefined}
              autoComplete="off"
              spellCheck={false}
              value={value}
              maxLength={kind === "voice" ? 120 : 200}
              disabled={disabled}
              onChange={(event) => picker.type(event.target.value)}
              onBlur={picker.commit}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || isComposingKey(event.nativeEvent)) return;
                event.preventDefault();
                event.currentTarget.blur();
              }}
              placeholder={placeholder}
            />
          )}
        </div>
        {sample}
      </div>
    </Field>
  );
}

export function ForgetVoiceServer({
  disabled,
  onForget,
}: {
  disabled: boolean;
  onForget: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const text = forgetVoiceServerText();
  return (
    <>
      <Button
        type="button"
        variant="destructive-secondary"
        disabled={disabled}
        onClick={() => setConfirming(true)}
      >
        {text.label}
      </Button>
      {confirming ? (
        <ConfirmDialog
          title={text.title}
          description={text.description}
          confirmLabel={text.confirm}
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            onForget();
          }}
        />
      ) : null}
    </>
  );
}

export function VoiceTranscriptionFields({
  server,
  credential,
  models,
  showVocabulary,
}: VoiceTranscriptionFieldsProps) {
  const { t } = useLingui();
  const streamingId = useId();
  const transcriptionVocabularyId = useId();
  const sttBaseUrlId = useId();
  const sttApiKeyId = useId();
  const { baseUrl, sttBaseUrl, sttModel, sttApiKey, streaming, transcriptionVocabulary } =
    server.fields;
  return (
    <>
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
          onChange={(event) => server.changeTranscriptionEndpoint(event.target.value)}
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
            onChange={(event) => server.changeTranscriptionKey(event.target.value)}
            placeholder={t`Optional`}
          />
        </Field>
      ) : null}
      <VoiceServerField
        kind="transcription"
        value={sttModel}
        endpoint={sttBaseUrl.trim() || baseUrl}
        choices={models}
        onChange={server.changeTranscriptionModel}
      />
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
            onChange={(event) => server.changeVocabulary(event.target.value)}
          />
        </Field>
      ) : null}
      <div className="mt-5 flex items-center justify-between gap-3">
        <FieldLabel htmlFor={streamingId}>
          <Trans>Stream call audio</Trans>
        </FieldLabel>
        <Switch id={streamingId} checked={streaming} onCheckedChange={server.changeStreaming} />
      </div>
    </>
  );
}
