import type { BotAvatarSet } from "@rakazo/contracts";
import { accountDisplay, botNameColor, personColors } from "@rakazo/core";
import { fontWeight, typeScale } from "@rakazo/ui-tokens";
import type { ReactNode } from "react";
import { Text, View } from "react-native";
import type { MobileMessage } from "../../lib/api/mobile-types";
import { mobileTokens } from "../../lib/appearance/appearance";
import { BotAvatar } from "../bots/bot-avatar";

const AVATAR_SIZE = 20;

/** Who wrote a bubble, in their own color: a bot's face or a person's initial, then the name. */
export function SpeakerLabel({
  name,
  author,
  bot,
}: {
  name: string;
  /** Set when a person wrote it. */
  author?: MobileMessage["author"];
  bot?: { id?: string; color?: string; nameColor?: string; avatarSet?: BotAvatarSet };
}) {
  const tokens = mobileTokens();
  const person = author ? personColors(author.id, tokens) : undefined;
  let avatar: ReactNode = null;
  if (person)
    avatar = (
      <View
        style={{
          width: AVATAR_SIZE,
          height: AVATAR_SIZE,
          borderRadius: AVATAR_SIZE / 2,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: person.avatar,
        }}
      >
        <Text
          allowFontScaling={false}
          style={{ color: person.avatarText, fontSize: 11, fontWeight: fontWeight.semibold }}
        >
          {accountDisplay({ name }, name).initial}
        </Text>
      </View>
    );
  else if (bot?.color)
    avatar = (
      <BotAvatar color={bot.color} avatarSet={bot.avatarSet} identity={bot.id} size={AVATAR_SIZE} />
    );
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginBottom: 4 }}>
      {avatar ? (
        <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          {avatar}
        </View>
      ) : null}
      <Text
        numberOfLines={1}
        style={{
          flexShrink: 1,
          color: person?.name ?? botNameColor(bot?.nameColor, tokens),
          ...typeScale.footnote,
          fontWeight: fontWeight.semibold,
        }}
      >
        {name}
      </Text>
    </View>
  );
}
