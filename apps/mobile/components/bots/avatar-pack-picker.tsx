import { useLingui } from "@lingui/react/macro";
import type { BotAvatarSet } from "@rakazo/contracts";
import { avatarPackSamples } from "@rakazo/core/illustrated-avatar";
import { avatarPackOptions } from "@rakazo/i18n/avatar-label";
import { Text, View } from "react-native";
import { useMobileTokens } from "../../lib/native/native";
import { NativeSymbol } from "../native/native-symbol";
import { MenuPickerMenu } from "../ui/menu-picker";
import { BotAvatar } from "./bot-avatar";

export function AvatarPackPicker({
  label,
  value,
  disabled = false,
  onChange,
  onCustom,
}: {
  label: string;
  value?: BotAvatarSet;
  disabled?: boolean;
  onCustom?: () => void;
  onChange: (set: BotAvatarSet) => void;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const sample = avatarPackSamples[0]!;
  const packs = avatarPackOptions(value, onChange);
  return (
    <MenuPickerMenu
      label={label}
      choices={onCustom ? [...packs.choices, { key: "custom", label: t`Custom…` }] : packs.choices}
      value={packs.value}
      disabled={disabled}
      onChange={(key) => (key === "custom" ? onCustom?.() : packs.select(key))}
    >
      <View style={{ flexDirection: "row", gap: 6, alignItems: "center", paddingVertical: 8 }}>
        <Text style={{ flex: 1, fontSize: 16, color: tokens.foreground }}>{label}</Text>
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          {packs.choices.map(({ key }) => (
            <BotAvatar
              key={key}
              {...sample}
              avatarSet={key}
              size={key === (value ?? "organic") ? 30 : 22}
            />
          ))}
        </View>
        <Text style={{ color: tokens.foreground }}>{packs.label}</Text>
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
