import { useLingui } from "@lingui/react/macro";
import type { ResolvedAppearance } from "@rakazo/ui-tokens";
import { UI_THEME_PRESETS } from "@rakazo/ui-tokens";
import { defaultCustomTheme } from "@rakazo/ui-tokens/custom-theme";
import { useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { SettingsGroup, SettingsRow } from "../../../components/settings/settings-group";
import { SettingsScreen } from "../../../components/settings/settings-screen";
import {
  getCachedCustomTheme,
  setCustomTheme,
  setThemePreference,
} from "../../../lib/appearance/ui-theme";
import { useMobileTokens, useResolvedAppearance } from "../../../lib/native/native";

const HEX6 = /^#[0-9a-f]{6}$/i;

function modeSwatches(
  mode: ResolvedAppearance,
): Record<"background" | "surface" | "accent", string[]> {
  const palettes = UI_THEME_PRESETS.map((preset) => (mode === "dark" ? preset.dark : preset.light));
  return {
    background: [...new Set(palettes.map((p) => p.background.toUpperCase()))],
    surface: [...new Set(palettes.map((p) => p.card.toUpperCase()))],
    accent: [...new Set(palettes.map((p) => p.link.toUpperCase()))],
  };
}

function ColorRow({
  label,
  value,
  swatches,
  onChange,
}: {
  label: string;
  value: string;
  swatches: string[];
  onChange: (hex: string) => void;
}) {
  const tokens = useMobileTokens();
  const [draft, setDraft] = useState(value);

  return (
    <View style={{ paddingHorizontal: 16, paddingVertical: 12, gap: 10 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
        <Text style={{ fontSize: 16, color: tokens.foreground }}>{label}</Text>
        <TextInput
          value={draft}
          onChangeText={(text) => {
            const next = text.trim();
            setDraft(next);
            if (HEX6.test(next)) onChange(next.toUpperCase());
          }}
          onBlur={() => setDraft(value)}
          autoCapitalize="characters"
          autoCorrect={false}
          maxLength={7}
          style={{
            width: 96,
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: tokens.border,
            color: tokens.foreground,
            fontSize: 14,
            textAlign: "center",
          }}
        />
      </View>
      <View style={{ flexDirection: "row", gap: 10 }}>
        {swatches.map((hex) => {
          const selected = value.toUpperCase() === hex.toUpperCase();
          return (
            <Pressable
              key={hex}
              accessibilityRole="button"
              accessibilityLabel={`${label} ${hex}`}
              onPress={() => {
                setDraft(hex);
                onChange(hex);
              }}
              style={{
                width: 30,
                height: 30,
                borderRadius: 15,
                backgroundColor: hex,
                borderWidth: selected ? 2.5 : 1,
                borderColor: selected ? tokens.primary : tokens.border,
              }}
            />
          );
        })}
      </View>
    </View>
  );
}

export default function CustomThemeScreen() {
  const { t } = useLingui();
  const mode = useResolvedAppearance();
  const custom = getCachedCustomTheme();
  const modeColors = custom[mode];
  const paletteSwatches = modeSwatches(mode);

  const updateColor = (field: "background" | "surface" | "accent", hex: string) => {
    void setCustomTheme({ ...custom, [mode]: { ...custom[mode], [field]: hex } });
    void setThemePreference("custom");
  };

  return (
    <SettingsScreen>
      <SettingsGroup>
        <ColorRow
          key={`${mode}-bg-${modeColors.background}`}
          label={t`Background`}
          value={modeColors.background}
          swatches={paletteSwatches.background}
          onChange={(hex) => updateColor("background", hex)}
        />
        <ColorRow
          key={`${mode}-surface-${modeColors.surface}`}
          label={t`Surface`}
          value={modeColors.surface}
          swatches={paletteSwatches.surface}
          onChange={(hex) => updateColor("surface", hex)}
        />
        <ColorRow
          key={`${mode}-accent-${modeColors.accent}`}
          label={t`Accent`}
          value={modeColors.accent}
          swatches={paletteSwatches.accent}
          onChange={(hex) => updateColor("accent", hex)}
        />
      </SettingsGroup>

      <SettingsGroup>
        <SettingsRow
          title={t`Reset`}
          onPress={() => {
            const defaults = defaultCustomTheme();
            void setCustomTheme({ ...custom, [mode]: defaults[mode] });
          }}
        />
      </SettingsGroup>
    </SettingsScreen>
  );
}
