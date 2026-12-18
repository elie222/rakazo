import { useLingui } from "@lingui/react/macro";
import { mobileRadius } from "@rakazo/ui-tokens";
import type { StyleProp, TextStyle } from "react-native";
import { StyleSheet, TextInput } from "react-native";
import { native, useThemedStyles } from "../../lib/native/native";

export function ListSearchInput({
  query,
  setQuery,
  placeholder,
  accessibilityLabel,
  style,
}: {
  query: string;
  setQuery: (query: string) => void;
  placeholder?: string;
  accessibilityLabel?: string;
  style?: StyleProp<TextStyle>;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const label = placeholder ?? t`Search`;
  return (
    <TextInput
      accessibilityLabel={accessibilityLabel ?? label}
      placeholder={label}
      placeholderTextColor={native.secondaryLabel}
      value={query}
      onChangeText={setQuery}
      autoCapitalize="none"
      autoCorrect={false}
      returnKeyType="search"
      style={[styles.search, style]}
    />
  );
}
function createStyles() {
  return StyleSheet.create({
    search: {
      color: native.label,
      backgroundColor: native.fill,
      borderRadius: mobileRadius.input,
      padding: 12,
      marginBottom: 16,
      fontSize: 17,
    },
  });
}
