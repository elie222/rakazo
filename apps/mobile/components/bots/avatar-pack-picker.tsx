import type { BotAvatarSet } from "@rakazo/contracts";
import { BotAvatarSetSchema } from "@rakazo/contracts";
import { avatarPackSamples } from "@rakazo/core/illustrated-avatar";
import { avatarLabel } from "@rakazo/i18n/avatar-label";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useMobileTokens } from "../../lib/native/native";
import { NativeSymbol } from "../native/native-symbol";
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
  const [open, setOpen] = useState(false);
  return (
    <View accessibilityLabel={label}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        disabled={disabled}
        onPress={() => setOpen(!open)}
        style={{ flexDirection: "row", gap: 8, alignItems: "center", paddingVertical: 8 }}
      >
        <Text style={{ flex: 1, fontSize: 16, color: tokens.foreground }}>{label}</Text>
        <BotAvatar
          identity="portrait-0"
          color={avatarPackSamples[0]!}
          avatarSet={value}
          size={32}
        />
        <Text style={{ color: tokens.foreground }}>{avatarLabel(value ?? "organic")}</Text>
        <NativeSymbol
          ios={open ? "chevron.up" : "chevron.down"}
          android={open ? "chevron-up" : "chevron-down"}
          size={14}
          color={tokens.mutedForeground}
        />
      </Pressable>
      {open
        ? BotAvatarSetSchema.options.map((set) => (
            <Pressable
              key={set}
              accessibilityRole="button"
              accessibilityLabel={avatarLabel(set)}
              accessibilityState={{ selected: value === set }}
              disabled={disabled}
              onPress={() => {
                setOpen(false);
                if (value !== set) onChange(set);
              }}
              style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 7 }}
            >
              {avatarPackSamples.map((color, i) => (
                <BotAvatar
                  key={color}
                  color={color}
                  identity={`portrait-${i}`}
                  size={36}
                  avatarSet={set}
                />
              ))}
              <Text style={{ flex: 1, color: tokens.foreground, fontSize: 16, marginLeft: 6 }}>
                {avatarLabel(set)}
              </Text>
              {value === set ? (
                <NativeSymbol
                  ios="checkmark"
                  android="checkmark"
                  size={16}
                  color={tokens.foreground}
                />
              ) : null}
            </Pressable>
          ))
        : null}
    </View>
  );
}
