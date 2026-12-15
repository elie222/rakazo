import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { BotAvatarSet } from "@rakazo/contracts";
import { BOT_COLORS } from "@rakazo/contracts";
import {
  botLookState,
  botLookWithColor,
  botLookWithShape,
  SHIPPED_BOT_AVATAR_SHAPE_KEYS,
} from "@rakazo/core";
import { wardrobeChoices } from "@rakazo/core/illustrated-avatar";
import { avatarLabel } from "@rakazo/i18n/avatar-label";
import { typeScale } from "@rakazo/ui-tokens";
import type { ReactNode } from "react";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";

import { useMobileTokens } from "../../lib/native/native";
import { Chevron } from "../ui/row-accessories";
import { AvatarArtwork, BotAvatar } from "./bot-avatar";

/**
 * The shape grid and color row for a bot's look, as on web. With `organicIdentities`, the grid
 * offers the organic body each identity draws (for a bot that has no id yet); without them,
 * "Default" restores the bot's own organic body.
 */
export function BotLookPicker({
  value,
  identity,
  organicIdentities,
  avatarSet,
  disabled = false,
  onChange,
}: {
  value: string;
  identity?: string;
  organicIdentities?: readonly string[];
  avatarSet: BotAvatarSet;
  /** While the look is being saved, so what is shown stays what is saved. */
  disabled?: boolean;
  onChange: (value: string, identity?: string) => void;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const { photo, shapeIndex: shape, color, defaultLook } = botLookState(value);
  const labeled = !organicIdentities;
  const [wardrobeOpen, setWardrobeOpen] = useState(!organicIdentities);
  const wardrobe = wardrobeChoices(avatarSet, value, identity ?? "");
  const wardrobeSummary = avatarSet === "birds" ? avatarLabel("outfit") : t`Accessories`;

  return (
    <View style={{ gap: 20 }}>
      {avatarSet === "organic" ? (
        <View>
          {labeled ? <Label>{t`Shape`}</Label> : null}
          <View accessibilityRole="radiogroup" style={grid}>
            {organicIdentities ? (
              organicIdentities.map((organic, index) => (
                <Choice
                  disabled={disabled}
                  key={organic}
                  label={t`Shape ${ph({ number: index + 1 })}`}
                  selected={defaultLook && identity === organic}
                  onPress={() => onChange(defaultLook ? value : color, organic)}
                >
                  <BotAvatar color={color} identity={organic} size={40} />
                </Choice>
              ))
            ) : (
              <Choice
                disabled={disabled}
                label={t`Default`}
                selected={defaultLook}
                onPress={() => {
                  if (!defaultLook) onChange(color);
                }}
              >
                <BotAvatar color={color} identity={identity} size={40} />
              </Choice>
            )}
            {SHIPPED_BOT_AVATAR_SHAPE_KEYS.map((key, index) => (
              <Choice
                disabled={disabled}
                key={key}
                label={t`Shape ${ph({ number: index + 1 + (organicIdentities?.length ?? 0) })}`}
                selected={shape === index}
                onPress={() => onChange(botLookWithShape(color, index))}
              >
                <BotAvatar color={botLookWithShape(color, index)} identity={identity} size={40} />
              </Choice>
            ))}
          </View>
        </View>
      ) : null}
      <View>
        {labeled ? <Label>{t`Color`}</Label> : null}
        <View accessibilityRole="radiogroup" style={grid}>
          {BOT_COLORS.map((option, index) => {
            const selected = !photo && color.toLowerCase() === option.toLowerCase();
            return (
              <Pressable
                key={option}
                accessibilityRole="radio"
                accessibilityLabel={t`Color ${ph({ number: index + 1 })}`}
                accessibilityState={{ checked: selected, disabled }}
                disabled={disabled}
                onPress={() => onChange(botLookWithColor(value, option))}
                style={{
                  width: 40,
                  height: 40,
                  borderRadius: 20,
                  padding: 3,
                  borderWidth: 2,
                  borderColor: selected ? tokens.foreground : "transparent",
                }}
              >
                <View
                  style={{
                    flex: 1,
                    borderRadius: 20,
                    backgroundColor: option,
                    borderWidth: 1,
                    borderColor: tokens.border,
                  }}
                />
              </Pressable>
            );
          })}
        </View>
      </View>
      {wardrobe.length > 0 ? (
        <View style={{ gap: 16 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: wardrobeOpen }}
            onPress={() => setWardrobeOpen((open) => !open)}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              alignSelf: "flex-start",
              paddingVertical: 4,
            }}
          >
            <Text style={{ color: tokens.mutedForeground, ...typeScale.footnote }}>
              {wardrobeSummary}
            </Text>
            <Chevron expanded={wardrobeOpen} size={12} />
          </Pressable>
          {wardrobeOpen
            ? wardrobe.map(({ key, items }) => (
                <View key={key}>
                  {wardrobe.length > 1 ? <Label>{avatarLabel(key)}</Label> : null}
                  <View accessibilityRole="radiogroup" style={grid}>
                    {items.map((option) => (
                      <Choice
                        key={option.item}
                        label={avatarLabel(option.item, key)}
                        disabled={disabled || option.selected}
                        selected={option.selected}
                        onPress={() => onChange(option.value)}
                      >
                        <AvatarArtwork xml={option.art} size={36} />
                      </Choice>
                    ))}
                  </View>
                </View>
              ))
            : null}
        </View>
      ) : null}
    </View>
  );
}

const grid = {
  flexDirection: "row",
  flexWrap: "wrap",
  justifyContent: "center",
  gap: 10,
} as const;

function Label({ children }: { children: string }) {
  const tokens = useMobileTokens();
  return (
    <Text style={{ color: tokens.mutedForeground, ...typeScale.footnote, marginBottom: 8 }}>
      {children}
    </Text>
  );
}

function Choice({
  disabled,
  label,
  selected,
  onPress,
  children,
}: {
  disabled: boolean;
  label: string;
  selected: boolean;
  onPress: () => void;
  children: ReactNode;
}) {
  const tokens = useMobileTokens();
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={label}
      accessibilityState={{ checked: selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={{
        padding: 4,
        borderRadius: 14,
        borderWidth: 2,
        borderColor: selected ? tokens.foreground : "transparent",
      }}
    >
      {children}
    </Pressable>
  );
}
