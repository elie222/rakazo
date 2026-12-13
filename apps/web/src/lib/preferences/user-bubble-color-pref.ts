import { createStoredPreference } from "./stored-preference";

/** Whether your own messages wear the chat's bot color or the neutral bubble. */
export type UserBubbleColor = "bot" | "neutral";

const USER_BUBBLE_COLOR_STORAGE_KEY = "rakazo.userBubbleColor";

function normalizeUserBubbleColor(raw: string | null | undefined): UserBubbleColor {
  return raw?.trim().toLowerCase() === "neutral" ? "neutral" : "bot";
}

export const userBubbleColorPreference = createStoredPreference<UserBubbleColor>({
  key: USER_BUBBLE_COLOR_STORAGE_KEY,
  parse: normalizeUserBubbleColor,
  serialize: normalizeUserBubbleColor,
});
