import { plural, t } from "@lingui/core/macro";
import type { MessageBlock } from "@rakazo/contracts";
import { Pressable, Text } from "react-native";
import { mobileTokens } from "../../lib/appearance/appearance";
import type { MessageActionProps } from "./message-bubble";

type BotEventBlock = Extract<MessageBlock, { kind: "bot_event_sent" | "bot_event_received" }>;

export function botEventBlock(blocks: readonly MessageBlock[]): BotEventBlock | undefined {
  return blocks.find(
    (block): block is BotEventBlock =>
      block.kind === "bot_event_sent" || block.kind === "bot_event_received",
  );
}

/** The event view is web-only for now; mobile names the event and the bots it went between. */
export function EventReceiptLine({
  block,
  actionProps,
}: {
  block: BotEventBlock;
  actionProps: MessageActionProps;
}) {
  const tokens = mobileTokens();
  const topic = block.event.slice(block.event.indexOf(".") + 1);
  const only =
    block.kind === "bot_event_sent" && block.toBots.length === 1 ? block.toBots[0] : null;
  const label =
    block.kind === "bot_event_received"
      ? t`${topic} from ${block.fromBotName}`
      : only
        ? t`Sent ${topic} to ${only.botName}`
        : block.toBots.length > 1
          ? t`${plural(block.toBots.length, { one: `Sent ${topic} to # bot`, other: `Sent ${topic} to # bots` })}`
          : t`Sent ${topic}`;
  return (
    <Pressable {...actionProps} style={{ width: "100%", paddingVertical: 4, alignItems: "center" }}>
      <Text style={{ color: tokens.mutedForeground, fontSize: 13.5, textAlign: "center" }}>
        {label}
      </Text>
    </Pressable>
  );
}
