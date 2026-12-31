import { uiThemeChoices, uiThemeLabel } from "@rakazo/i18n/ui-theme";
import type { UiThemeSelection } from "@rakazo/ui-tokens/custom-theme";
import { isUiThemeSelection, tokensForThemeSelection } from "@rakazo/ui-tokens/custom-theme";
import { Text, View } from "react-native";
import { getCachedCustomTheme } from "../../lib/appearance/ui-theme";
import { useMobileTokens, useResolvedAppearance } from "../../lib/native/native";
import { NativeSymbol } from "../native/native-symbol";
import { MenuPickerMenu } from "../ui/menu-picker";

export function ThemePicker({
  label,
  value,
  onChange,
  onCustom,
}: {
  label: string;
  value: UiThemeSelection;
  onChange: (theme: UiThemeSelection) => void;
  onCustom?: () => void;
}) {
  const tokens = useMobileTokens();
  const appearance = useResolvedAppearance();
  const preview = tokensForThemeSelection(value, appearance, getCachedCustomTheme());
  const choices = uiThemeChoices();

  return (
    <MenuPickerMenu
      label={label}
      choices={choices}
      value={value}
      onChange={(key) => {
        if (key === "custom") {
          onCustom?.();
          return;
        }
        if (isUiThemeSelection(key)) onChange(key);
      }}
    >
      <View style={{ flexDirection: "row", gap: 8, alignItems: "center", paddingVertical: 8 }}>
        <Text style={{ flex: 1, fontSize: 16, color: tokens.foreground }}>{label}</Text>
        <View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={{
            flexDirection: "row",
            width: 22,
            height: 22,
            borderRadius: 11,
            overflow: "hidden",
            borderWidth: 1,
            borderColor: tokens.border,
          }}
        >
          <View style={{ flex: 1, backgroundColor: preview.background }} />
          <View style={{ flex: 1, backgroundColor: preview.link }} />
        </View>
        <Text style={{ color: tokens.foreground }}>{uiThemeLabel(value)}</Text>
        <NativeSymbol
          ios="chevron.up.chevron.down"
          android="chevron-down"
          size={14}
          color={tokens.mutedForeground}
        />
      </View>
    </MenuPickerMenu>
  );
}
