import { ph, t } from "@lingui/core/macro";
import type { MessageBlock } from "@rakazo/contracts";
import {
  isApprovalAccepted,
  isSettledApprovalBlock,
  selectedAskActionLabel,
  settledApprovalTitle,
} from "@rakazo/core";
import { fontWeight, typeScale } from "@rakazo/ui-tokens";
import { useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { allowsSpace } from "../../lib/cards/ask-action-label";
import type { withUserBubble } from "../../lib/messages/user-bubble";
import { NativeSymbol } from "../native/native-symbol";
import type { MessageActionProps } from "../thread/message-bubble";

type AskMessageBlock = Extract<MessageBlock, { kind: "ask" }>;
type AskAction = NonNullable<AskMessageBlock["actions"]>[number];

export function formatApprovalAnswer(
  answer: string | undefined,
  actions: AskAction[] | undefined,
  approval: boolean,
): string {
  if (!answer) return t`Answered`;
  const selectedAction = actions?.find((action) => action.id === answer);
  const outcome = selectedAction?.outcome;
  if (approval && outcome === "created") return t`Created`;
  if (approval && outcome === "cancelled") return t`Cancelled`;
  if (approval && answer === "allow" && selectedAction?.label === "Apply now") return t`Approved`;
  if (approval && answer === "allow")
    return allowsSpace(actions) ? t`Allowed in this space` : t`Allowed once`;
  if (approval && answer === "always") return t`Always allowed`;
  if (approval && answer === "deny") return t`Denied`;
  return t`Answered: ${ph({ answer: selectedAskActionLabel(answer, actions) })}`;
}

export function isSettledApproval(block: AskMessageBlock): boolean {
  return isSettledApprovalBlock(block);
}

export function SettledApprovalRow({
  askBlock,
  statusLabel,
  tokens,
  actionProps,
}: {
  askBlock: AskMessageBlock;
  statusLabel: string;
  tokens: ReturnType<typeof withUserBubble>;
  actionProps: MessageActionProps;
}) {
  const [expanded, setExpanded] = useState(false);
  const title = settledApprovalTitle(askBlock.text);
  const label = askBlock.expired ? t`Expired` : statusLabel;
  const accepted = isApprovalAccepted(askBlock, askBlock.answer);
  const row = (
    <View
      style={{
        flexDirection: "row",
        flexWrap: askBlock.detail ? "nowrap" : "wrap",
        alignItems: "center",
        gap: 8,
        paddingVertical: 4,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 1 }}>
        {askBlock.detail ? (
          <NativeSymbol
            ios={expanded ? "chevron.down" : "chevron.right"}
            android={expanded ? "chevron-down" : "chevron-forward"}
            size={11}
            color={tokens.mutedForeground}
          />
        ) : null}
        <NativeSymbol
          ios={accepted ? "checkmark" : "xmark"}
          android={accepted ? "checkmark" : "close"}
          size={12}
          color={tokens.mutedForeground}
        />
        <Text
          {...(askBlock.detail ? {} : actionProps)}
          numberOfLines={askBlock.detail && !expanded ? 1 : undefined}
          style={{ flexShrink: 1, color: tokens.mutedForeground, ...typeScale.secondary }}
        >
          {title}
        </Text>
      </View>
      <Text
        style={{
          color: tokens.faintForeground,
          ...typeScale.secondary,
          fontWeight: fontWeight.medium,
        }}
      >
        {label}
      </Text>
    </View>
  );
  return (
    <View style={{ maxWidth: 576 }}>
      {askBlock.detail ? (
        <Pressable
          {...actionProps}
          onPress={() => setExpanded((open) => !open)}
          accessibilityRole="button"
          accessibilityState={{ expanded }}
        >
          {row}
        </Pressable>
      ) : (
        row
      )}
      {expanded && askBlock.detail ? (
        <Text
          style={{
            marginLeft: 18,
            marginTop: 4,
            borderLeftWidth: 1,
            borderLeftColor: tokens.border,
            paddingLeft: 10,
            color: tokens.mutedForeground,
            ...(askBlock.detailFormat === "text"
              ? typeScale.secondary
              : {
                  ...typeScale.caption,
                  fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
                }),
          }}
        >
          {askBlock.detail}
        </Text>
      ) : null}
    </View>
  );
}
