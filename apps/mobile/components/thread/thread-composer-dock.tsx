import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { REPLY_QUOTE_COMMENT_MAX_LENGTH } from "@rakazo/contracts";
import { replyAttachment } from "@rakazo/core";
import { typeScale } from "@rakazo/ui-tokens";
import type { ReactNode } from "react";
import { useContext, useEffect, useRef } from "react";
import { Image, Platform, Pressable, Text, TextInput, View } from "react-native";
import type { SharedValue } from "react-native-reanimated";
import Animated, { interpolate, useAnimatedStyle } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { MobileMessage } from "../../lib/api/mobile-types";
import { mobileTokens } from "../../lib/appearance/appearance";
import type { MobileArtifactTarget } from "../../lib/artifacts/artifact-open";
import { CallKeyboardContext } from "../../lib/calls/call-keyboard-context";
import type { ThreadColumnPadding } from "../../lib/thread/scroll/thread-edges";
import type { PendingAttachment } from "../../lib/thread/send/thread-attachments";
import type { ArmedQuote } from "../../lib/thread/send/thread-send";
import { previewMessageText } from "../../lib/thread/thread-message-text";
import { ComposerReplyPreview } from "../composer/composer-reply-preview";
import { ReplyDismissButton } from "../composer/reply-dismiss-button";
import { GlassSurface } from "../native/glass-surface";
import { NativeSymbol } from "../native/native-symbol";
import { ThreadEdgeFade } from "./thread-edge-fade";

/**
 * Holds the composer above the keyboard, with the reply being written and the draft's
 * attachments over it.
 */
export function ThreadComposerDock({
  hidden,
  keyboardProgress,
  columnPadding,
  notice,
  onHeight,
  replyTarget,
  authorOf,
  replyQuotes,
  onRemoveQuote,
  onCommentQuote,
  threadTarget,
  onDismissReply,
  attachmentNotice,
  attachments,
  onRemoveAttachment,
  selectionBar,
  children,
}: {
  hidden: boolean;
  /** Frame by frame, including a swipe that drags the keyboard down. */
  keyboardProgress: SharedValue<number>;
  columnPadding: ThreadColumnPadding;
  /** Shown above the reply, as part of the dock. */
  notice: ReactNode;
  /** The space the list must keep clear: the dock at rest, not following the keyboard. */
  onHeight: (height: number) => void;
  replyTarget: MobileMessage | null;
  authorOf: (message: MobileMessage) => string;
  /** The passages the reply quotes; none for a reply to the whole message. */
  replyQuotes: readonly ArmedQuote[];
  onRemoveQuote: (index: number) => void;
  onCommentQuote: (index: number, comment: string) => void;
  threadTarget?: MobileArtifactTarget;
  onDismissReply: () => void;
  attachmentNotice: string | null;
  attachments: readonly PendingAttachment[];
  onRemoveAttachment: (id: string) => void;
  /** Takes the composer's place while messages are being chosen; the composer stays mounted. */
  selectionBar?: ReactNode;
  children: ReactNode;
}) {
  const tokens = mobileTokens();
  const { t } = useLingui();
  const insets = useSafeAreaInsets();
  const rootOwnsBottom = useContext(CallKeyboardContext);
  // An iPhone window that runs the screen's full height, status bar to home indicator, rests the
  // input on the safe area as system apps do. Other iOS windows (landscape, iPad, one pane of a
  // dual-screen phone) keep it just above the indicator.
  const fullHeightPhone = Platform.OS === "ios" && !Platform.isPad && insets.top > 0;
  const composerRestingPadding = rootOwnsBottom
    ? 12
    : fullHeightPhone
      ? insets.bottom
      : Platform.OS === "ios"
        ? Math.max(insets.bottom - 14, 8)
        : Math.max(insets.bottom + 12, 24);
  // Hands the composer from the keyboard to the safe area as the keyboard moves, so it never
  // dips into the home indicator and then jumps back up.
  const composerKeyboardPadding = useAnimatedStyle(() => ({
    paddingBottom: interpolate(keyboardProgress.value, [0, 1], [composerRestingPadding, 12]),
  }));

  // Ends about halfway up the input, following it as the keyboard moves.
  const fadeHeight = useAnimatedStyle(() => ({
    height: interpolate(keyboardProgress.value, [0, 1], [composerRestingPadding, 12]) + 22,
  }));

  // A read-only chat has no composer, but its messages can still be chosen and copied.
  const controlsShown = !hidden || Boolean(selectionBar);
  const noticeHeight = useRef(0);
  const controlsHeight = useRef(0);
  const report = () =>
    onHeight(
      noticeHeight.current + (controlsShown ? controlsHeight.current + composerRestingPadding : 0),
    );
  useEffect(report, [composerRestingPadding, controlsShown, onHeight]);

  return (
    // Floats over the messages, which scroll underneath it; only its controls take touches.
    <View
      pointerEvents="box-none"
      style={[
        { position: "absolute", left: 0, right: 0, bottom: 0, maxHeight: "100%" },
        columnPadding,
      ]}
    >
      {controlsShown ? <ThreadEdgeFade edge="bottom" style={fadeHeight} /> : null}
      <View
        pointerEvents="box-none"
        onLayout={(event) => {
          noticeHeight.current = event.nativeEvent.layout.height;
          report();
        }}
      >
        {notice}
      </View>
      <Animated.View
        pointerEvents="box-none"
        style={[
          { display: controlsShown ? "flex" : "none", flexShrink: 1 },
          composerKeyboardPadding,
        ]}
      >
        <View
          pointerEvents="box-none"
          style={{ flexShrink: 1 }}
          onLayout={(event) => {
            controlsHeight.current = event.nativeEvent.layout.height;
            report();
          }}
        >
          {selectionBar}
          <View
            pointerEvents="box-none"
            style={{ display: selectionBar || hidden ? "none" : "flex", flexShrink: 1 }}
          >
            {replyQuotes.length ? (
              replyQuotes.map((quote, index) => (
                <ReplySurface key={`${quote.message.id}:${quote.text}`}>
                  <View style={{ flex: 1 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                      <ComposerReplyPreview
                        author={authorOf(quote.message)}
                        quote={quote.text}
                        text={quote.text}
                      />
                      <ReplyDismissButton onPress={() => onRemoveQuote(index)} />
                    </View>
                    {replyQuotes.length > 1 || quote.comment ? (
                      <TextInput
                        value={quote.comment ?? ""}
                        onChangeText={(comment) => onCommentQuote(index, comment)}
                        maxLength={REPLY_QUOTE_COMMENT_MAX_LENGTH}
                        placeholder={t`Add a comment`}
                        placeholderTextColor={tokens.mutedForeground}
                        accessibilityLabel={t`Add a comment`}
                        returnKeyType="done"
                        style={{
                          color: tokens.foreground,
                          ...typeScale.footnote,
                          paddingVertical: 4,
                        }}
                      />
                    ) : null}
                  </View>
                </ReplySurface>
              ))
            ) : replyTarget ? (
              <ReplySurface>
                <ComposerReplyPreview
                  author={authorOf(replyTarget)}
                  text={previewMessageText(replyTarget)}
                  attachment={replyAttachment(replyTarget.blocks)}
                  threadTarget={threadTarget}
                />
                <ReplyDismissButton onPress={onDismissReply} />
              </ReplySurface>
            ) : null}
            {attachmentNotice ? (
              <Text style={{ color: tokens.warning, marginTop: 12, fontSize: 13 }}>
                {attachmentNotice}
              </Text>
            ) : null}
            {attachments.length ? (
              <View
                style={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  alignItems: "center",
                  gap: 8,
                  marginTop: 12,
                }}
              >
                {attachments.map((attachment) =>
                  attachment.previewUri ? (
                    <View key={attachment.id} style={{ paddingTop: 6, paddingEnd: 6 }}>
                      <Image
                        source={{ uri: attachment.previewUri }}
                        style={{
                          width: 56,
                          height: 56,
                          borderRadius: 12,
                          borderWidth: 1,
                          borderColor: tokens.border,
                        }}
                      />
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t`Remove ${ph({ name: attachment.name })}`}
                        hitSlop={8}
                        onPress={() => onRemoveAttachment(attachment.id)}
                        style={{
                          position: "absolute",
                          top: 0,
                          end: 0,
                          width: 22,
                          height: 22,
                          borderRadius: 11,
                          borderWidth: 1,
                          borderColor: tokens.border,
                          backgroundColor: tokens.card,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <NativeSymbol
                          ios="xmark"
                          android="close"
                          size={11}
                          color={tokens.mutedForeground}
                        />
                      </Pressable>
                    </View>
                  ) : (
                    <View
                      key={attachment.id}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 8,
                        borderRadius: 999,
                        borderWidth: 1,
                        borderColor: tokens.border,
                        backgroundColor: tokens.card,
                        paddingHorizontal: 12,
                        paddingVertical: 8,
                      }}
                    >
                      <NativeSymbol
                        ios="paperclip"
                        android="attach"
                        size={16}
                        color={tokens.mutedForeground}
                      />
                      <Text style={{ color: tokens.foreground, maxWidth: 140 }} numberOfLines={1}>
                        {attachment.name}
                      </Text>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t`Remove ${ph({ name: attachment.name })}`}
                        onPress={() => onRemoveAttachment(attachment.id)}
                      >
                        <NativeSymbol
                          ios="xmark"
                          android="close"
                          size={14}
                          color={tokens.mutedForeground}
                        />
                      </Pressable>
                    </View>
                  ),
                )}
              </View>
            ) : null}
            {children}
          </View>
        </View>
      </Animated.View>
    </View>
  );
}

/** The glass row the reply, or each quote, sits in above the composer. */
function ReplySurface({ children }: { children: ReactNode }) {
  const tokens = mobileTokens();
  return (
    <GlassSurface
      style={{
        marginTop: 12,
        borderRadius: 999,
        paddingStart: 16,
        paddingEnd: 10,
        paddingVertical: 8,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
      }}
      fallbackStyle={{
        borderRadius: 14,
        borderWidth: 1,
        borderColor: tokens.glassStroke,
        backgroundColor: tokens.glassFill,
        paddingStart: 12,
        paddingEnd: 12,
        paddingVertical: 10,
      }}
    >
      {children}
    </GlassSurface>
  );
}
