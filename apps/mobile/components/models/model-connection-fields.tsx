import { useLingui } from "@lingui/react/macro";
import { useStarterCreditRecovery } from "@rakazo/chat-ui/hooks";
import { useRouter } from "expo-router";
import { Text, TextInput, View } from "react-native";
import { analyticsClient, reportStarterCreditRecovery } from "../../lib/native/analytics-surface";
import { native, useThemedStyles } from "../../lib/native/native";
import { NativeActionButton } from "../native/native-action-button";
import { SettingsRow } from "../settings/settings-group";
import { createModelsStyles } from "./model-connection-styles";

export function StarterCreditRecoveryButton() {
  const { t } = useLingui();
  const router = useRouter();
  const clicked = useStarterCreditRecovery(analyticsClient().surface, reportStarterCreditRecovery);
  return (
    <NativeActionButton
      label={t`Try with Rakazo credits`}
      prominence="plain"
      onPress={() => {
        clicked();
        router.dismissTo("/");
      }}
    />
  );
}

/** A row that shows or hides the section below it. */
export function DisclosureRow({
  label,
  expanded,
  onPress,
}: {
  label: string;
  expanded: boolean;
  onPress: () => void;
}) {
  const styles = useThemedStyles(createModelsStyles);
  return (
    <View style={styles.card}>
      <SettingsRow
        title={label}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        chevron={expanded ? "down" : "right"}
        onPress={onPress}
      />
    </View>
  );
}

/** A whole-number limit, such as maximum output tokens. */
export function LimitField({
  label,
  value,
  onChangeText,
  maxLength,
  busy,
  placeholder,
}: {
  label: string;
  value: string;
  onChangeText: (next: string) => void;
  maxLength: number;
  busy: boolean;
  /** The value that applies while the field is empty. */
  placeholder?: string;
}) {
  const styles = useThemedStyles(createModelsStyles);
  return (
    <View>
      <Text style={styles.sectionTitle}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        editable={!busy}
        keyboardType="number-pad"
        maxLength={maxLength}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={native.tertiaryLabel}
        style={styles.keyInput}
        value={value}
      />
    </View>
  );
}
