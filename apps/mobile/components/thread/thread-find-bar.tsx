import { useLingui } from "@lingui/react/macro";
import { useRef } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { mobileTokens } from "../../lib/appearance/appearance";
import { useBackPress } from "../../lib/native/use-back-press";
import { useThreadFind } from "../../lib/thread/thread-find";
import { GlassIconButton } from "../native/glass-icon-button";
import { GlassSurface } from "../native/glass-surface";
import { NativeSymbol } from "../native/native-symbol";
import { ThreadErrorNotice } from "./thread-error-notice";

/** Replaces the composer while finding text in the open chat, from its newest match back. */
export function ThreadFindBar({
  botId,
  groupId,
  focused,
  onJump,
  onClose,
}: {
  botId?: string;
  groupId?: string;
  focused: boolean;
  onJump: (messageId: string, words: string, controller: AbortController) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const tokens = mobileTokens();
  const lastJump = useRef<AbortController | null>(null);
  const find: ReturnType<typeof useThreadFind> = useThreadFind(
    groupId ? { groupId } : { botId },
    (messageId) => {
      lastJump.current = new AbortController();
      return onJump(messageId, find.query, lastJump.current);
    },
    () => lastJump.current?.abort(),
  );
  const { query, setQuery, position, step, error, retry, jumpError } = find;
  // Only the focused chat answers Back, so a screen opened over it still closes first.
  useBackPress(focused, onClose);
  const fallbackStyle = {
    borderWidth: 1,
    borderColor: tokens.glassStroke,
    backgroundColor: tokens.glassFill,
  };

  return (
    <View>
      <ThreadErrorNotice
        error={error ?? jumpError}
        summary={null}
        retry={error ? retry : undefined}
      />
      <View style={{ marginTop: 12, flexDirection: "row", alignItems: "center", gap: 8 }}>
        <GlassSurface
          style={{
            flex: 1,
            borderRadius: 999,
            paddingStart: 16,
            paddingEnd: 6,
            flexDirection: "row",
            alignItems: "center",
          }}
          fallbackStyle={fallbackStyle}
        >
          <TextInput
            testID="thread-find-field"
            accessibilityLabel={t`Find in chat`}
            placeholder={t`Find in chat`}
            placeholderTextColor={tokens.mutedForeground}
            autoFocus
            value={query}
            onChangeText={setQuery}
            onSubmitEditing={() => step(1)}
            submitBehavior="submit"
            autoCorrect={false}
            autoCapitalize="none"
            returnKeyType="search"
            style={{
              flex: 1,
              minHeight: 44,
              color: tokens.foreground,
              fontSize: 17,
              writingDirection: "auto",
            }}
          />
          {position !== null ? (
            <Text
              accessibilityLiveRegion="polite"
              style={{
                color: tokens.mutedForeground,
                fontSize: 15,
                fontVariant: ["tabular-nums"],
                paddingHorizontal: 6,
              }}
            >
              {position || t`No matches`}
            </Text>
          ) : null}
          {(
            [
              { label: t`Previous match`, ios: "chevron.up", android: "chevron-up", by: 1 },
              { label: t`Next match`, ios: "chevron.down", android: "chevron-down", by: -1 },
            ] as const
          ).map(({ label, ios, android, by }) => (
            <Pressable
              key={ios}
              accessibilityRole="button"
              accessibilityLabel={label}
              accessibilityState={{ disabled: !position }}
              disabled={!position}
              onPress={() => step(by)}
              style={{
                width: 36,
                height: 44,
                alignItems: "center",
                justifyContent: "center",
                opacity: position ? 1 : 0.4,
              }}
            >
              <NativeSymbol ios={ios} android={android} size={17} color={tokens.foreground} />
            </Pressable>
          ))}
        </GlassSurface>
        <GlassIconButton
          accessibilityLabel={t`Close`}
          ios="xmark"
          android="close"
          size={44}
          fallbackStyle={fallbackStyle}
          onPress={onClose}
        />
      </View>
    </View>
  );
}
