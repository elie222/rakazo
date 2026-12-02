import { t } from "@lingui/core/macro";
import type { ExtraReplyQuote, ReplyPreview } from "@rakazo/contracts";
import { isPageOriginReply, replyLineLabel } from "@rakazo/core";
import { typeScale } from "@rakazo/ui-tokens";
import type { ReactElement } from "react";
import type { GestureResponderEvent } from "react-native";
import { Pressable, Text, View } from "react-native";
import { mobileTokens } from "../../lib/appearance/appearance";
import type { MobileArtifactTarget } from "../../lib/artifacts/artifact-open";
import { ReplyThumbnail } from "../composer/reply-thumbnail";
import { NativeSymbol } from "../native/native-symbol";

export function ReplyLine({
  targetId,
  quote,
  comment,
  extraQuotes,
  preview,
  author,
  fallbackText,
  threadTarget,
  onJump,
  onLongPress,
}: {
  targetId?: string;
  quote?: string;
  comment?: string;
  extraQuotes?: readonly ExtraReplyQuote[];
  preview?: ReplyPreview | null;
  author: string;
  fallbackText?: string;
  threadTarget?: MobileArtifactTarget;
  onJump?: (id: string) => void;
  /** Opens the message menu where the lines sit inside it, since each line takes the touch. */
  onLongPress?: (event: GestureResponderEvent) => void;
}) {
  if (!targetId && quote == null) return null;
  if (isPageOriginReply({ replyQuote: quote, replyPreview: preview })) return null;
  const unavailable = preview === null || !targetId;
  const text = replyLineLabel({ replyQuote: quote, replyPreview: preview }, fallbackText, {
    photo: t`Photo`,
    attachment: t`Attachment`,
  });
  const tokens = mobileTokens();
  const withComment = (line: ReactElement, note: string | undefined, key: string) =>
    note ? (
      <View key={key} style={{ marginBottom: 6, gap: 2 }}>
        {line}
        <Text
          numberOfLines={3}
          selectable={false}
          style={{ color: tokens.foreground, opacity: 0.8, ...typeScale.footnote }}
        >
          {note}
        </Text>
      </View>
    ) : (
      line
    );
  const first = (
    <Pressable
      key="first"
      accessibilityRole={unavailable ? "text" : "button"}
      onPress={
        unavailable
          ? undefined
          : () => {
              if (targetId) onJump?.(targetId);
            }
      }
      onLongPress={onLongPress}
      style={{ flexDirection: "row", alignItems: "center", gap: 4, marginBottom: comment ? 0 : 6 }}
    >
      {unavailable ? null : (
        <NativeSymbol
          ios="arrowshape.turn.up.left"
          android="arrow-undo"
          size={12}
          color={tokens.mutedForeground}
        />
      )}
      {unavailable ? null : (
        <ReplyThumbnail attachment={preview?.attachment} threadTarget={threadTarget} />
      )}
      <Text
        numberOfLines={1}
        selectable={false}
        style={{ flexShrink: 1, color: tokens.mutedForeground, ...typeScale.footnote }}
      >
        {unavailable ? t`Original message unavailable` : `${author}: ${text}`}
      </Text>
    </Pressable>
  );
  if (!comment && !extraQuotes?.length) return first;
  return (
    <>
      {withComment(first, comment, "first")}
      {extraQuotes?.map((extra, index) =>
        withComment(
          <Pressable
            key={`line:${extra.messageId}:${index}`}
            accessibilityRole="button"
            onPress={() => onJump?.(extra.messageId)}
            onLongPress={onLongPress}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              marginBottom: extra.comment ? 0 : 6,
            }}
          >
            <NativeSymbol
              ios="arrowshape.turn.up.left"
              android="arrow-undo"
              size={12}
              color={tokens.mutedForeground}
            />
            <Text
              numberOfLines={1}
              selectable={false}
              style={{ flexShrink: 1, color: tokens.mutedForeground, ...typeScale.footnote }}
            >
              {extra.text}
            </Text>
          </Pressable>,
          extra.comment,
          `extra:${extra.messageId}:${index}`,
        ),
      )}
    </>
  );
}
