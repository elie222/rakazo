import { splitReplyBubblesPreference } from "@rakazo/chat-ui/reply-bubbles";
import { useSyncExternalStore } from "react";
import { createDevicePreference } from "./device-preference";

export const splitReplyBubbles = createDevicePreference(splitReplyBubblesPreference);

export function useSplitReplyBubbles() {
  return useSyncExternalStore(splitReplyBubbles.subscribe, splitReplyBubbles.get, () => false);
}
