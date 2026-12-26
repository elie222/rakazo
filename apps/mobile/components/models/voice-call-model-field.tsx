import { useLingui } from "@lingui/react/macro";
import { CUSTOM_CALL_MODEL, useVoiceCallModel } from "@rakazo/chat-ui/voice-settings";
import type { VoiceModelInfo } from "@rakazo/contracts";
import { TextInput, View } from "react-native";
import { native, useThemedStyles } from "../../lib/native/native";
import { createVoiceStyles } from "../../lib/voice/voice-settings-styles";
import { MenuPicker } from "../ui/menu-picker";

/** Picks one of the provider's suggested call models, or lets the user enter any model id. */
export function VoiceCallModelField({
  models,
  value,
  disabled,
  onSave,
}: {
  models: VoiceModelInfo[];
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
      {callModel.customOpen ? (
        <TextInput
          accessibilityLabel={t`Call model ID`}
          autoCapitalize="none"
          autoCorrect={false}
          editable={!disabled}
          maxLength={64}
          value={callModel.draft}
          onChangeText={callModel.setDraft}
          onBlur={callModel.commitCustom}
          onSubmitEditing={callModel.commitCustom}
          placeholder={t`Model ID`}
          placeholderTextColor={native.tertiaryLabel}
          style={styles.input}
        />
      ) : null}
    </>
  );
}
