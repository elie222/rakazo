import { useLingui } from "@lingui/react/macro";
import { isModelRequiredSendError } from "@rakazo/core";
import { typeScale } from "@rakazo/ui-tokens";
import { useState } from "react";
import { Alert, Image, Platform, Pressable, Text, View } from "react-native";
import type { UserBubble } from "../../lib/messages/user-bubble";
import { withUserBubble } from "../../lib/messages/user-bubble";
import { openModelSettings } from "../../lib/models/model-settings";
import { showIOSActionSheet } from "../../lib/native/ios-action-sheet";
import { useMobileTokens } from "../../lib/native/native";
import type { SendAttempt } from "../../lib/thread/send/thread-feedback";
import { NativeSymbol } from "../native/native-symbol";

export function FailedSendBubble({
  attempt,
  onRetry,
  onDelete,
  needsModel,
  userBubble,
}: {
  attempt: SendAttempt;
  onRetry: () => void;
  onDelete: () => void;
  /** Whether the account still has no model; unknown keeps the saved send error. */
  needsModel?: boolean;
  userBubble?: UserBubble;
}) {
  const { t } = useLingui();
  const tokens = withUserBubble(useMobileTokens(), userBubble);
  const { payload, state } = attempt;
  const sending = state === "pending";
  const retryable = state === "failed" || state === "queued";
  // Once a model is connected, the saved missing-model error is stale and retrying can work.
  const modelRequired = isModelRequiredSendError(attempt.error) && needsModel !== false;
  // A missing model isn't fixed by retrying, so the caption names the cause instead.
  const caption = sending
    ? t`Sending…`
    : attempt.imageConfirmation
      ? t`Not sent. Tap for options`
      : modelRequired
        ? t`Not sent. No model`
        : retryable
          ? t`Not sent. Tap to retry`
          : t`Not sent`;
  const messageLabel = [payload.displayText, ...payload.attachments.map(({ name }) => name)]
    .filter(Boolean)
    .join(", ");
  const color = sending ? tokens.mutedForeground : tokens.destructive;

  function showActions(manage = true) {
    const actions = [
      ...(modelRequired ? [{ text: t`Add model`, onPress: openModelSettings }] : []),
      ...(attempt.imageConfirmation
        ? [
            {
              text: t`Send as file`,
              onPress: () => {
                attempt.imageHandling = "file";
                onRetry();
              },
            },
          ]
        : []),
      // Retrying can't help until a model is added; tapping the bubble still retries.
      ...(retryable && !modelRequired && !attempt.imageConfirmation
        ? [{ text: t`Try again`, onPress: onRetry }]
        : []),
      ...(attempt.imageConfirmation && !manage
        ? [{ text: t`Try again`, onPress: onRetry }]
        : [{ text: t`Delete`, style: "destructive" as const, onPress: onDelete }]),
    ];
    // No header for a missing-model failure: Add model says it, and once connected it's stale.
    // A file choice must not suggest the model will understand the picture.
    const message = isModelRequiredSendError(attempt.error)
      ? undefined
      : attempt.imageConfirmation
        ? [attempt.error, t`The bot can use the file but won't see the picture.`]
            .filter(Boolean)
            .join("\n\n")
        : attempt.error;
    if (Platform.OS === "ios") {
      showIOSActionSheet(
        {
          message,
          options: [...actions.map((action) => action.text), t`Cancel`],
          destructiveButtonIndex:
            attempt.imageConfirmation && !manage ? undefined : actions.length - 1,
          cancelButtonIndex: actions.length,
        },
        (index) => actions[index]?.onPress(),
      );
    } else {
      // Android supports three buttons; the sheet can also be dismissed outside it.
      Alert.alert(caption, message, [...actions, { text: t`Cancel`, style: "cancel" as const }], {
        cancelable: true,
      });
    }
  }

  return (
    <View style={{ alignSelf: "flex-end", maxWidth: "90%", marginTop: 12, gap: 4 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={messageLabel ? `${messageLabel}. ${caption}` : caption}
        accessibilityHint={sending ? undefined : t`Long press to delete`}
        accessibilityState={{ disabled: sending }}
        disabled={sending}
        onPress={
          attempt.imageConfirmation ? () => showActions(false) : retryable ? onRetry : undefined
        }
        onLongPress={() => showActions()}
        style={{ gap: 4 }}
      >
        <View
          style={{
            borderRadius: 20,
            backgroundColor: tokens.chatUser,
            paddingHorizontal: 14,
            paddingVertical: 12,
            gap: 8,
            opacity: 0.8,
          }}
        >
          {payload.replyPreview ? (
            <Text
              numberOfLines={3}
              style={{
                color: tokens.chatUserForeground,
                fontSize: 13,
                borderLeftWidth: 2,
                borderLeftColor: tokens.border,
                paddingLeft: 8,
              }}
            >
              {payload.replyPreview}
            </Text>
          ) : null}
          {payload.displayText ? (
            <Text style={{ color: tokens.chatUserForeground, ...typeScale.body }}>
              {payload.displayText}
            </Text>
          ) : null}
          {payload.attachments.map((attachment) => (
            <FailedAttachmentPreview
              key={attachment.id}
              attachment={attachment}
              textColor={tokens.chatUserForeground}
            />
          ))}
        </View>
        <View
          style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 4 }}
        >
          {!sending ? (
            <NativeSymbol
              ios="exclamationmark.circle.fill"
              android="alert-circle"
              size={13}
              color={color}
            />
          ) : null}
          <Text style={{ color, fontSize: 13 }}>{caption}</Text>
        </View>
      </Pressable>
      {modelRequired && !sending ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t`Connect a model`}
          onPress={() => openModelSettings()}
          style={({ pressed }) => ({
            alignSelf: "flex-end",
            marginTop: 6,
            paddingHorizontal: 18,
            paddingVertical: 11,
            borderRadius: 999,
            backgroundColor: tokens.primary,
            opacity: pressed ? 0.85 : 1,
          })}
        >
          <Text style={{ color: tokens.primaryForeground, fontSize: 15, fontWeight: "600" }}>
            {t`Connect a model`}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function FailedAttachmentPreview({
  attachment,
  textColor,
}: {
  attachment: SendAttempt["payload"]["attachments"][number];
  textColor: string;
}) {
  const { t } = useLingui();
  const [failedUri, setFailedUri] = useState<string | null>(null);
  const previewUri = attachment.previewUri;
  if (previewUri && failedUri !== previewUri) {
    return (
      <Image
        source={{ uri: previewUri }}
        onError={() => setFailedUri(previewUri)}
        style={{ width: 180, height: 120, borderRadius: 12 }}
      />
    );
  }
  const label = attachment.mimeType.startsWith("image/") ? t`Image` : attachment.name;
  return <Text style={{ color: textColor, fontSize: 13 }}>{label}</Text>;
}
