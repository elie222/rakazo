import type { SpaceBot } from "@rakazo/contracts";
import { usesLogoAvatar } from "@rakazo/core";
import { StyleSheet, View } from "react-native";
import { useReducedMotion } from "react-native-reanimated";
import type { MobileBot } from "../../../lib/api/mobile-types";
import { mobileTokens } from "../../../lib/appearance/appearance";
import { useThemedStyles } from "../../../lib/native/native";
import { BotAvatar } from "../../bots/bot-avatar";

/** The avatar in a one-to-one chat's title capsule. */
export const CHAT_TITLE_AVATAR_SIZE = 28;

function createChatTitleAvatarStyles() {
  const size = CHAT_TITLE_AVATAR_SIZE;
  return StyleSheet.create({
    placeholder: {
      width: size,
      height: size,
      borderRadius: size / 2,
      backgroundColor: mobileTokens().secondary,
    },
  });
}

/**
 * The bot's avatar in a chat title. While the bot isn't known yet a plain circle holds the
 * avatar's place, so the capsule has its final width from the first frame of the push. The
 * avatar moves while its bot works and blinks at rest (`live`). It stays a picture at rest under
 * Reduce Motion, and for the Rakazo logo set, whose resting avatar would play its whole idle
 * loop rather than only blink (both lazy). While the bot writes its reply the chat already
 * shows that, so the avatar is static then, whatever its set: a picture, with no working dot
 * and no typing dots.
 */
export function ChatTitleAvatar({
  bot,
  status,
  composing,
}: {
  bot: MobileBot | SpaceBot | undefined;
  status: string | undefined;
  composing: boolean;
}) {
  const styles = useThemedStyles(createChatTitleAvatarStyles);
  const reducedMotion = useReducedMotion();
  if (!bot) {
    return (
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={styles.placeholder}
      />
    );
  }
  return (
    <BotAvatar
      color={bot.color}
      avatarSet={bot.avatarSet}
      identity={bot.id}
      size={CHAT_TITLE_AVATAR_SIZE}
      status={composing ? undefined : status}
      composing={composing}
      motion={composing ? "static" : reducedMotion || usesLogoAvatar(bot) ? "lazy" : "live"}
      muted={bot.notifyOnFinish === false}
    />
  );
}
