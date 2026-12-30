import { t } from "@lingui/core/macro";
import type { ReplyPreview, ReplyQuote } from "@rakazo/contracts";
import { isPageOriginReply, replyLineLabel } from "@rakazo/core";
import { typeScale } from "@rakazo/ui-tokens";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { mobileTokens } from "../../lib/appearance/appearance";
import type { MobileArtifactTarget } from "../../lib/artifacts/artifact-open";
import { ReplyThumbnail } from "../composer/reply-thumbnail";
import { NativeSymbol } from "../native/native-symbol";
import type { MessageActionProps } from "./message-bubble";

export function ReplyLine({
  targetId,
  quote,
  preview,
  author,
  fallbackText,
  threadTarget,
  onViewReplies,
}: {
  targetId?: string;
  quote?: string;
  preview?: ReplyPreview | null;
  author: string;
  fallbackText?: string;
  threadTarget?: MobileArtifactTarget;
  onViewReplies?: () => void;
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
      accessibilityHint={!unavailable && onViewReplies ? t`View thread` : undefined}
      hitSlop={5}
      onPress={unavailable ? undefined : onViewReplies}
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
      {!unavailable && onViewReplies ? (
        <NativeSymbol
          ios="chevron.forward"
          android="chevron-forward"
          size={12}
          color={tokens.mutedForeground}
        />
      ) : null}
    </Pressable>
  );
}

type QuoteProps = {
  color: string;
  onJump: (id: string) => void;
  actionProps: MessageActionProps;
};

export function QuoteLines({
  quotes,
  hasBody,
  ...props
}: QuoteProps & { quotes: readonly ReplyQuote[]; hasBody: boolean }) {
  return (
    <View style={{ gap: 20, marginBottom: hasBody ? 12 : 0 }}>
      {quotes.map((quote, index) => (
        <QuoteLine key={`${quote.messageId}:${index}`} quote={quote} {...props} />
      ))}
    </View>
  );
}

function QuoteLine({ quote, color, onJump, actionProps }: QuoteProps & { quote: ReplyQuote }) {
  const [expanded, setExpanded] = useState(false);
  const preview = quote.quote.replace(/\s+/gu, " ");
  const excerpt = preview.slice(0, 120);
  return (
    <View style={{ gap: 5 }}>
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          accessibilityLabel={expanded ? quote.quote : excerpt}
          onPress={() => setExpanded((value) => !value)}
          {...actionProps}
          style={{
            flexDirection: "row",
            alignItems: "flex-start",
            gap: 5,
            flexShrink: 1,
            opacity: 0.9,
          }}
        >
          <NativeSymbol
            ios="quote.opening"
            android={{ material: "format-quote-open" }}
            size={14}
            color={color}
          />
          <Text
            numberOfLines={expanded ? undefined : 1}
            style={{ flexShrink: 1, color, ...typeScale.footnote }}
          >
            {expanded ? quote.quote : preview}
          </Text>
          <NativeSymbol
            ios={expanded ? "chevron.up" : "chevron.down"}
            android={expanded ? "chevron-up" : "chevron-down"}
            size={14}
            color={color}
          />
        </Pressable>
        {expanded ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t`Jump to quoted message: ${excerpt}`}
            hitSlop={6}
            onPress={() => onJump(quote.messageId)}
          >
            <NativeSymbol ios="arrow.up.left" android="arrow-up-outline" size={16} color={color} />
          </Pressable>
        ) : null}
      </View>
      {quote.comment ? (
        <Text selectable style={{ color, ...typeScale.body }}>
          {quote.comment}
        </Text>
      ) : null}
    </View>
  );
}
