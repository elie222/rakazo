import type { ReplyPreview, ReplyQuote } from "@autobots/contracts";
import { isPageOriginReply, replyLineLabel } from "@autobots/core";
import { typeScale } from "@autobots/ui-tokens";
import { t } from "@lingui/core/macro";
import type { GestureResponderEvent } from "react-native";
import { Pressable, Text, View } from "react-native";
import { mobileTokens } from "../../lib/appearance/appearance";
import type { MobileArtifactTarget } from "../../lib/artifacts/artifact-open";
import { ReplyThumbnail } from "../composer/reply-thumbnail";
import { NativeSymbol } from "../native/native-symbol";

export function ReplyLine({
  targetId,
  quote,
  preview,
  author,
  fallbackText,
  threadTarget,
  onJump,
}: {
  targetId?: string;
  quote?: string;
  preview?: ReplyPreview | null;
  author: string;
  fallbackText?: string;
  threadTarget?: MobileArtifactTarget;
  onJump?: (id: string) => void;
}) {
  if (!targetId && quote == null) return null;
  if (isPageOriginReply({ replyQuote: quote, replyPreview: preview })) return null;
  const unavailable = preview === null || !targetId;
  const text = replyLineLabel({ replyQuote: quote, replyPreview: preview }, fallbackText, {
    photo: t`Photo`,
    attachment: t`Attachment`,
  });
  const tokens = mobileTokens();
  return (
    <Pressable
      accessibilityRole={unavailable ? "text" : "button"}
      onPress={
        unavailable
          ? undefined
          : () => {
              if (targetId) onJump?.(targetId);
            }
      }
      style={{ flexDirection: "row", alignItems: "center", gap: 4, marginBottom: 6 }}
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
}

/** A reply's picked quotes, each with the comment written on it. */
export function QuoteLines({
  quotes,
  speaker,
  onJump,
  onLongPress,
}: {
  quotes: readonly ReplyQuote[];
  /** Who sent a reply made only of quotes, which has no bubble to name them. */
  speaker?: string;
  onJump?: (id: string) => void;
  /** Opens the message menu when the quotes are the whole message, since each line takes the touch. */
  onLongPress?: (event: GestureResponderEvent) => void;
}) {
  const tokens = mobileTokens();
  const lines = quotes.map((quote, index) => (
    <View key={`${quote.messageId}:${index}`} style={{ marginBottom: 6, gap: 2 }}>
      <Pressable
        accessibilityRole="button"
        onPress={() => onJump?.(quote.messageId)}
        onLongPress={onLongPress}
        style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
      >
        <NativeSymbol
          ios="text.quote"
          android={{ material: "format-quote-open" }}
          size={12}
          color={tokens.mutedForeground}
        />
        <Text
          numberOfLines={1}
          selectable={false}
          style={{ flexShrink: 1, color: tokens.mutedForeground, ...typeScale.footnote }}
        >
          {quote.quote}
        </Text>
      </Pressable>
      {quote.comment ? (
        <Text selectable style={{ color: tokens.foreground, ...typeScale.footnote }}>
          {quote.comment}
        </Text>
      ) : null}
    </View>
  ));
  return speaker ? (
    <>
      <Text style={{ color: tokens.mutedForeground, marginBottom: 4, ...typeScale.footnote }}>
        {speaker}
      </Text>
      {lines}
    </>
  ) : (
    lines
  );
}
