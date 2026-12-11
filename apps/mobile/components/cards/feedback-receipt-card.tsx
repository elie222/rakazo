import { useLingui } from "@lingui/react/macro";
import type { MessageBlock } from "@rakazo/contracts";
import { typeScale } from "@rakazo/ui-tokens";
import { Pressable, Text } from "react-native";
import { useMobileTokens } from "../../lib/native/native";
import type { MessageActionProps } from "../thread/message-bubble";
import { ThreadCard } from "./ThreadCard";

export function FeedbackReceiptCard({
  block,
  actionProps,
}: {
  block: Extract<MessageBlock, { kind: "feedback_receipt" }>;
  actionProps: MessageActionProps;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  return (
    <Pressable {...actionProps}>
      <ThreadCard surface="card" gap={6}>
        <Text style={{ ...typeScale.cardTitle, color: tokens.foreground }}>
          {block.reportKind === "bug" ? t`Bug report sent` : t`Feedback sent`}
        </Text>
        <Text style={{ ...typeScale.body, color: tokens.foreground }}>{block.description}</Text>
        <Text style={{ ...typeScale.caption, color: tokens.mutedForeground }}>
          {t`Receipt ${block.reportId}`}
        </Text>
      </ThreadCard>
    </Pressable>
  );
}
