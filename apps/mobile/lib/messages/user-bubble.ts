import type { ColorTokens } from "@rakazo/ui-tokens";

export type UserBubble = { background: string; foreground: string };

const bubbleTokenCache = new WeakMap<ColorTokens, Map<string, ColorTokens>>();

/** Your bubbles take the bot's color in its own chat. */
export function withUserBubble(
  tokens: ColorTokens,
  userBubble: UserBubble | undefined,
): ColorTokens {
  if (!userBubble) return tokens;
  let byColor = bubbleTokenCache.get(tokens);
  if (!byColor) {
    byColor = new Map();
    bubbleTokenCache.set(tokens, byColor);
  }
  const key = `${userBubble.background}\0${userBubble.foreground}`;
  let cached = byColor.get(key);
  if (!cached) {
    cached = {
      ...tokens,
      chatUser: userBubble.background,
      chatUserForeground: userBubble.foreground,
    };
    byColor.set(key, cached);
  }
  return cached;
}
