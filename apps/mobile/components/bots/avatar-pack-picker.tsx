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
}: {
  label: string;
  value?: BotAvatarSet;
  disabled?: boolean;
  onChange: (set: BotAvatarSet) => void;
}) {
  const tokens = useMobileTokens();
  const packs = avatarPackOptions(value, onChange);
  return (
    <MenuPickerMenu
      label={label}
      choices={packs.choices}
      value={packs.value}
      disabled={disabled}
      onChange={packs.select}
    >
      <View style={{ flexDirection: "row", gap: 6, alignItems: "center", paddingVertical: 8 }}>
        <Text style={{ flex: 1, fontSize: 16, color: tokens.foreground }}>{label}</Text>
        {avatarPackSamples.map((sample) => (
          <BotAvatar key={sample.identity} {...sample} avatarSet={value} size={28} />
        ))}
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
