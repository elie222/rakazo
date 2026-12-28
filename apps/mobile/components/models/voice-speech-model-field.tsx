import { useLingui } from "@lingui/react/macro";
import type { VoiceModelInfo } from "@rakazo/contracts";
import { Text, TextInput, View } from "react-native";
import { native, useThemedStyles } from "../../lib/native/native";
import { createVoiceStyles } from "../../lib/voice/voice-settings-styles";
import { MenuPicker } from "../ui/menu-picker";

/** Picks one of the provider's listed speech models, or takes a typed one when it lists none. */
export function VoiceSpeechModelField({
  models,
  value,
  defaultLabel,
  disabled,
  onChange,
  onSave,
}: {
  models: VoiceModelInfo[];
  value: string;
  defaultLabel: string | null;
  disabled: boolean;
  onChange: (model: string) => void;
  onSave: (model: string) => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createVoiceStyles);
  if (models.length) {
    return (
      <View style={styles.group}>
        <MenuPicker
          label={t`Speech model`}
          disabled={disabled}
          choices={[
            { key: "", label: defaultLabel ? t`Default (${defaultLabel})` : t`Default` },
            // Keep a saved model the provider no longer lists.
            ...(value && !models.some((model) => model.id === value)
              ? [{ key: value, label: value }]
              : []),
            ...models.map((model) => ({ key: model.id, label: model.label })),
          ]}
          value={value}
          onChange={(model) => {
            onChange(model);
            onSave(model);
          }}
        />
      </View>
    );
  }
  return (
    <>
      <Text style={styles.fieldLabel}>{t`Speech model`}</Text>
      <TextInput
        accessibilityLabel={t`Speech model`}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!disabled}
        value={value}
        onChangeText={onChange}
        onBlur={() => onSave(value)}
        onSubmitEditing={() => onSave(value)}
        placeholder={defaultLabel ? t`Default (${defaultLabel})` : t`Optional`}
        placeholderTextColor={native.tertiaryLabel}
        style={styles.input}
      />
    </>
  );
}
