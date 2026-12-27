import { useLingui } from "@lingui/react/macro";
import type { VoiceCredential, VoiceDraftField } from "@rakazo/contracts";
import {
  DEFAULT_COMPATIBLE_STT_MODEL,
  MAX_TRANSCRIPTION_VOCABULARY_LENGTH,
  savedVoiceTranscriptionVocabulary,
} from "@rakazo/contracts";
import type { StyleProp, TextStyle } from "react-native";
import { Text, TextInput } from "react-native";

export function VoiceTranscriptionFields({
  credential,
  baseUrl,
  sttModel,
  sttBaseUrl,
  sttApiKey,
  transcriptionVocabulary,
  showVocabulary,
  placeholderTextColor,
  fieldLabelStyle,
  inputStyle,
  edit,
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
  placeholderTextColor: string;
  fieldLabelStyle: StyleProp<TextStyle>;
  inputStyle: StyleProp<TextStyle>;
  edit: (field: VoiceDraftField, set: (value: string) => void) => (value: string) => void;
  onEdit: (field: VoiceDraftField) => void;
  onSttModelChange: (value: string) => void;
  onTranscriptionVocabularyChange: (value: string) => void;
  onSttBaseUrlChange: (value: string) => void;
  onSttApiKeyChange: (value: string) => void;
}) {
  const { t } = useLingui();
  return (
    <>
      <Text style={fieldLabelStyle}>{t`Transcription model`}</Text>
      <TextInput
        accessibilityLabel={t`Transcription model`}
        autoCapitalize="none"
        autoCorrect={false}
        value={sttModel}
        onChangeText={edit("sttModel", onSttModelChange)}
        placeholder={DEFAULT_COMPATIBLE_STT_MODEL}
        placeholderTextColor={placeholderTextColor}
        style={inputStyle}
      />
      {showVocabulary ? (
        <>
          <Text style={fieldLabelStyle}>{t`Transcription vocabulary`}</Text>
          <TextInput
            accessibilityLabel={t`Transcription vocabulary`}
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={MAX_TRANSCRIPTION_VOCABULARY_LENGTH}
            placeholder={t`Names and terms (optional)`}
            placeholderTextColor={placeholderTextColor}
            value={
              transcriptionVocabulary ??
              savedVoiceTranscriptionVocabulary(credential, baseUrl, sttBaseUrl)
            }
            onChangeText={edit("transcriptionVocabulary", (value) => {
              onEdit("baseUrl");
              onEdit("sttBaseUrl");
              onTranscriptionVocabularyChange(value);
            })}
            style={inputStyle}
          />
        </>
      ) : null}
      <Text style={fieldLabelStyle}>{t`Transcription server URL`}</Text>
      <TextInput
        accessibilityLabel={t`Transcription server URL`}
        autoCapitalize="none"
        autoComplete="off"
        autoCorrect={false}
        inputMode="url"
        keyboardType="url"
        value={sttBaseUrl}
        onChangeText={edit("sttBaseUrl", onSttBaseUrlChange)}
        placeholder={baseUrl.trim() || "http://192.168.1.10:8880/v1"}
        placeholderTextColor={placeholderTextColor}
        style={inputStyle}
        textContentType="URL"
      />
      {sttBaseUrl.trim() ? (
        <TextInput
          accessibilityLabel={t`Transcription API key`}
          autoCapitalize="none"
          autoComplete="off"
          autoCorrect={false}
          importantForAutofill="no"
          value={sttApiKey}
          // The key belongs to this address, so a refresh must not swap it.
          onChangeText={edit("sttBaseUrl", onSttApiKeyChange)}
          placeholder={t`Optional`}
          placeholderTextColor={placeholderTextColor}
          secureTextEntry
          style={inputStyle}
          textContentType="none"
        />
      ) : null}
    </>
  );
}
