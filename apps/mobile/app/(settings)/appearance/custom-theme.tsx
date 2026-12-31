import { useLingui } from "@lingui/react/macro";
import { uiThemeLabel, uiThemeRadiusLabel } from "@rakazo/i18n/ui-theme";
import type { ResolvedAppearance, UiThemeId } from "@rakazo/ui-tokens";
import { UI_THEME_IDS, UI_THEME_PRESETS } from "@rakazo/ui-tokens";
import type { CustomThemeDefinition, UiThemeRadiusPreset } from "@rakazo/ui-tokens/custom-theme";
import {
  defaultCustomTheme,
  exportCustomThemeJson,
  parseCustomThemeJson,
  UI_THEME_RADIUS_PRESETS,
} from "@rakazo/ui-tokens/custom-theme";
import * as Clipboard from "expo-clipboard";
import { useState } from "react";
import { Alert, Pressable, Text, TextInput, View } from "react-native";
import { NativeSegmentedControl } from "../../../components/native/native-segmented-control";
import {
  SettingsGroup,
  SettingsLabel,
  SettingsRow,
} from "../../../components/settings/settings-group";
import { SettingsScreen } from "../../../components/settings/settings-screen";
import {
  getCachedCustomTheme,
  setCustomTheme,
  setThemePreference,
} from "../../../lib/appearance/ui-theme";
import {
  useMobileTokens,
  useResolvedAppearance,
  useThemedStyles,
} from "../../../lib/native/native";
import { createSettingsPageStyles } from "../../../lib/settings/settings-page-styles";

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
  const tokens = useMobileTokens();
  const resolved = useResolvedAppearance();
  const styles = useThemedStyles(createSettingsPageStyles);
  const [mode, setMode] = useState<ResolvedAppearance>(resolved);
  const custom = getCachedCustomTheme();

  const update = (next: CustomThemeDefinition) => {
    void setCustomTheme(next);
    void setThemePreference("custom");
  };

  const updateColor = (field: "background" | "surface" | "accent", hex: string) => {
    update({ ...custom, [mode]: { ...custom[mode], [field]: hex } });
  };

  const modeColors = custom[mode];
  const paletteSwatches = modeSwatches(mode);

  return (
    <SettingsScreen>
      <View style={styles.section}>
        <SettingsLabel>{t`Start from`}</SettingsLabel>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {UI_THEME_IDS.map((id: UiThemeId) => (
            <Pressable
              key={id}
              accessibilityRole="button"
              onPress={() => update(defaultCustomTheme(id))}
              style={{
                paddingHorizontal: 12,
                paddingVertical: 7,
                borderRadius: 999,
                backgroundColor: tokens.card,
                borderWidth: 1,
                borderColor: tokens.border,
              }}
            >
              <Text style={{ fontSize: 14, color: tokens.foreground }}>{uiThemeLabel(id)}</Text>
            </Pressable>
          ))}
        </View>
      </View>

      <View style={styles.section}>
        <SettingsLabel>{t`Mode`}</SettingsLabel>
        <NativeSegmentedControl
          accessibilityLabel={t`Mode`}
          value={mode}
          onChange={(next) => setMode(next)}
          options={[
            { value: "dark", label: t`Dark` },
            { value: "light", label: t`Light` },
          ]}
        />
      </View>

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

      <View style={styles.section}>
        <SettingsLabel>{t`Corners`}</SettingsLabel>
        <NativeSegmentedControl
          accessibilityLabel={t`Corners`}
          value={custom.radius}
          onChange={(next: UiThemeRadiusPreset) => update({ ...custom, radius: next })}
          options={UI_THEME_RADIUS_PRESETS.map((preset) => ({
            value: preset,
            label: uiThemeRadiusLabel(preset),
          }))}
        />
      </View>

      <SettingsGroup>
        <SettingsRow
          title={t`Copy theme JSON`}
          onPress={() =>
            void Clipboard.setStringAsync(exportCustomThemeJson(custom))
              .then(() => Alert.alert(t`Copied theme JSON`))
              .catch(() => Alert.alert(t`Couldn't copy to clipboard`))
          }
        />
        <SettingsRow
          title={t`Paste theme JSON`}
          onPress={() =>
            void Clipboard.getStringAsync()
              .then((text) => {
                const parsed = parseCustomThemeJson(text);
                if (!parsed) {
                  Alert.alert(t`Enter valid theme JSON with hex colors.`);
                  return;
                }
                update(parsed);
                Alert.alert(t`Theme applied`);
              })
              .catch(() => Alert.alert(t`Couldn't read clipboard`))
          }
        />
        <SettingsRow title={t`Reset`} onPress={() => update(defaultCustomTheme())} />
      </SettingsGroup>
    </SettingsScreen>
  );
}
