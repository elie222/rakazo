import { useLingui } from "@lingui/react/macro";
import { CUSTOM_CALL_MODEL, useVoiceCallModel } from "@rakazo/chat-ui/voice-settings";
import type { VoiceModelInfo } from "@rakazo/contracts";
import { liveCallDisclosure } from "@rakazo/i18n/voice";
import { Text, TextInput, View } from "react-native";
import { native, useThemedStyles } from "../../lib/native/native";
import { createVoiceStyles } from "../../lib/voice/voice-settings-styles";
import { NativeActionButton } from "../native/native-action-button";
import { MenuPicker } from "../ui/menu-picker";

/** Picks one of the provider's suggested call models, or lets the user enter any model id. */
export function VoiceCallModelField({
  models,
  server,
  value,
  disabled,
  onSave,
}: {
  models: VoiceModelInfo[];
  server?: string;
  value: string | null | undefined;
  disabled: boolean;
  onSave: (model: string) => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createVoiceStyles);
  const callModel = useVoiceCallModel(models, value, onSave);

  return (
    <>
      <View style={styles.group}>
        <MenuPicker
          label={t`Call model`}
          disabled={disabled}
          choices={[
            ...models.map(({ id, label }) => ({ key: id, label })),
            { key: CUSTOM_CALL_MODEL, label: t`Custom…` },
          ]}
          value={callModel.selected}
          onChange={callModel.select}
        />
      </View>
      {server && callModel.customOpen ? (
        <Text style={styles.note}>{liveCallDisclosure(server)}</Text>
      ) : null}
      {callModel.customOpen ? (
        <TextInput
          accessibilityLabel={t`Call model ID`}
          autoCapitalize="none"
          autoCorrect={false}
          editable={!disabled}
          maxLength={64}
          value={callModel.draft}
          onChangeText={callModel.setDraft}
          onBlur={server ? undefined : callModel.commitCustom}
          onSubmitEditing={callModel.commitCustom}
          placeholder={t`Model ID`}
          placeholderTextColor={native.tertiaryLabel}
          style={styles.input}
        />
      ) : null}
      {server && callModel.customOpen && callModel.changed ? (
        <NativeActionButton
          prominence="secondary"
          fill
          disabled={disabled}
          label={t`Save call model`}
          onPress={callModel.commitCustom}
        />
      ) : null}
    </>
  );
}
