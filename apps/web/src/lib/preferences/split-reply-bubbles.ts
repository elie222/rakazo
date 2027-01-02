import { splitReplyBubblesPreference } from "@rakazo/chat-ui/reply-bubbles";
import { createStoredPreference } from "./stored-preference";

export const splitReplyBubbles = createStoredPreference(splitReplyBubblesPreference);
