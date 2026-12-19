import type { MessageReaction } from "@rakazo/contracts";
import { MESSAGE_REACTIONS } from "@rakazo/contracts";
import { createDevicePreference } from "../preferences/device-preference";

const defaults: MessageReaction[] = ["👍", "❤️", "😂", "🎉"];

export function quickReactions(recent: string[]): MessageReaction[] {
  const supported = recent.filter((emoji): emoji is MessageReaction =>
    MESSAGE_REACTIONS.some((choice) => choice === emoji),
  );
  return [...new Set([...supported, ...defaults])].slice(0, 4);
}

export const recentReactions = createDevicePreference({
  key: "rakazo.message-reactions",
  parse: (raw) => quickReactions(raw?.split(" ") ?? []),
  serialize: (reactions) => reactions.join(" "),
});

export function rememberReaction(emoji: string) {
  const recent = recentReactions.get();
  if (recent[0] !== emoji) return recentReactions.set(quickReactions([emoji, ...recent]));
}
