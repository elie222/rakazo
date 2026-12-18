import { useLingui } from "@lingui/react/macro";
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
import { voiceFieldText } from "@rakazo/i18n/voice";
import { Text, TextInput, View } from "react-native";
import { native, useThemedStyles } from "../../lib/native/native";
import { createVoiceStyles } from "../../lib/voice/voice-settings-styles";
import { MenuPicker } from "../ui/menu-picker";
import { SettingsGroup, SettingsSwitch } from "./settings-group";

export function VoiceServerField(props: VoiceChoiceField) {
  const { kind, value, disabled } = props;
  const styles = useThemedStyles(createVoiceStyles);
  const picker = useVoiceChoice(props);
  const text = voiceFieldText(kind);
  const found = picker.options.length > 0;
  return (
    <>
      {found ? (
        <View style={styles.group}>
          <MenuPicker
            label={text.label}
            disabled={disabled}
            choices={[
              ...picker.options.map((choice) => ({ key: choice.value, label: choice.label })),
              { key: picker.other, label: text.other },
            ]}
            value={picker.selected}
            placeholder={text.choose}
            onChange={picker.choose}
          />
        </View>
      ) : (
        <Text style={styles.fieldLabel}>{text.label}</Text>
      )}
      {picker.listed ? null : (
        <TextInput
          accessibilityLabel={found ? text.manual : text.label}
          autoCapitalize="none"
          autoCorrect={false}
          editable={!disabled}
          maxLength={kind === "voice" ? 120 : 200}
          value={value}
          onChangeText={picker.type}
          onBlur={picker.commit}
          placeholder={
            kind === "voice"
              ? text.manual
              : kind === "speech"
                ? DEFAULT_COMPATIBLE_TTS_MODEL
                : DEFAULT_COMPATIBLE_STT_MODEL
          }
          placeholderTextColor={native.tertiaryLabel}
          style={styles.input}
        />
      )}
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
  const styles = useThemedStyles(createVoiceStyles);
  const { baseUrl, sttBaseUrl, sttModel, sttApiKey, streaming, transcriptionVocabulary } =
    server.fields;
  return (
    <>
      <Text style={styles.fieldLabel}>{t`Transcription server URL`}</Text>
      <TextInput
        accessibilityLabel={t`Transcription server URL`}
        autoCapitalize="none"
        autoComplete="off"
        autoCorrect={false}
        inputMode="url"
        keyboardType="url"
        value={sttBaseUrl}
        onChangeText={server.changeTranscriptionEndpoint}
        placeholder={baseUrl.trim() || "http://192.168.1.10:8880/v1"}
        placeholderTextColor={native.tertiaryLabel}
        style={styles.input}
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
          onChangeText={server.changeTranscriptionKey}
          placeholder={t`Optional`}
          placeholderTextColor={native.tertiaryLabel}
          secureTextEntry
          style={styles.input}
          textContentType="none"
        />
      ) : null}
      <VoiceServerField
        kind="transcription"
        endpoint={sttBaseUrl.trim() || baseUrl}
        value={sttModel}
        choices={models}
        onChange={server.changeTranscriptionModel}
      />
      {showVocabulary ? (
        <>
          <Text style={styles.fieldLabel}>{t`Transcription vocabulary`}</Text>
          <TextInput
            accessibilityLabel={t`Transcription vocabulary`}
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={MAX_TRANSCRIPTION_VOCABULARY_LENGTH}
            placeholder={t`Names and terms (optional)`}
            placeholderTextColor={native.tertiaryLabel}
            value={
              transcriptionVocabulary ??
              savedVoiceTranscriptionVocabulary(credential, baseUrl, sttBaseUrl)
            }
            onChangeText={server.changeVocabulary}
            style={styles.input}
          />
        </>
      ) : null}
      <SettingsGroup>
        <SettingsSwitch
          label={t`Stream call audio`}
          value={streaming}
          onChange={server.changeStreaming}
        />
      </SettingsGroup>
    </>
  );
}
