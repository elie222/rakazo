import { useLingui } from "@lingui/react/macro";
import { useEffect, useMemo } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { mobileTokens, resolveMobileAppearance } from "../../lib/appearance/appearance";
import { useBackPress } from "../../lib/native/use-back-press";
import { useThreadFind, useThreadFindOpen } from "../../lib/thread/thread-find";
import { GlassIconButton } from "../native/glass-icon-button";
import { GlassSurface } from "../native/glass-surface";
import { NativeSymbol } from "../native/native-symbol";
import { ThreadErrorNotice } from "./thread-error-notice";

/** Wires Find in chat state and its dock bar for Thread. */
export function useThreadFindDock({
  threadKey,
  threadId,
  botId,
  groupId,
  enabled,
  selecting,
  focused,
  onJump,
}: {
  threadKey: string | undefined;
  threadId?: string;
  botId?: string;
  groupId?: string;
  enabled: boolean;
  selecting: boolean;
  focused: boolean;
  onJump: (messageId: string) => Promise<void>;
}) {
  const { isOpen, open, close } = useThreadFindOpen(threadKey, threadId, !enabled);
  useEffect(() => {
    if (selecting) close();
  }, [selecting, close]);
  const bar = useMemo(
    () =>
      isOpen && !selecting ? (
        <ThreadFindBar
          botId={botId}
          groupId={groupId}
          focused={focused}
          onJump={onJump}
          onClose={close}
        />
      ) : undefined,
    [isOpen, close, selecting, botId, groupId, focused, onJump],
  );
  return { open: enabled ? open : undefined, bar };
}

/** Replaces the composer while finding text in the open chat, stepping from newest match back. */
function ThreadFindBar({
  botId,
  groupId,
  focused,
  onJump,
  onClose,
}: {
  botId?: string;
  groupId?: string;
  focused: boolean;
  onJump: (messageId: string) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const tokens = mobileTokens();
  const appearance = resolveMobileAppearance();
  const { query, setQuery, position, step, error, retry, jumpError } = useThreadFind(
    groupId ? { groupId } : { botId },
    onJump,
  );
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
            keyboardAppearance={appearance}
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
          testID="thread-find-close"
          accessibilityLabel={t`Close`}
          ios="xmark"
          android="close"
          size={44}
          color={tokens.foreground}
          fallbackStyle={fallbackStyle}
          onPress={onClose}
        />
      </View>
    </View>
  );
}
