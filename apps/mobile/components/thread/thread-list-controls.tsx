import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { fontWeight, typeScale } from "@rakazo/ui-tokens";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import { mobileTokens } from "../../lib/appearance/appearance";
import type { ThreadColumnPadding } from "../../lib/thread/scroll/thread-edges";
import type { ActivityMarkBot } from "../bots/activity-mark";
import { ActivityMark } from "../bots/activity-mark";
import { GlassSurface } from "../native/glass-surface";
import { NativeSymbol } from "../native/native-symbol";
import { ScrollToBottomButton } from "./scroll-to-bottom-button";

/** The bots still working on a reply, under the newest message. */
export function ThreadWorkingFooter({
  bots,
  label,
  startedAt,
  atBottom,
}: {
  bots: ReadonlyArray<ActivityMarkBot & { name?: string }>;
  label: string;
  startedAt?: string | null;
  atBottom: boolean;
}) {
  const { t } = useLingui();
  if (bots.length === 0) return null;
  const working =
    bots.length === 1
      ? t`${ph({ name: bots[0]?.name ?? t`Agent` })} is working`
      : t`${ph({ count: bots.length })} agents working`;
  return (
    <View
      accessible
      accessibilityLabel={`${working}. ${label}`}
      accessibilityRole="text"
      style={{ minHeight: 40, marginTop: 12, justifyContent: "center" }}
    >
      <ActivityMark bots={bots} atBottom={atBottom} label={label} startedAt={startedAt} />
    </View>
  );
}

export function LoadEarlierButton({ loading, onPress }: { loading: boolean; onPress: () => void }) {
  const tokens = mobileTokens();
  const { t } = useLingui();
  return (
    <Pressable
      accessibilityRole="button"
      disabled={loading}
      onPress={onPress}
      style={{
        alignSelf: "center",
        alignItems: "center",
        flexDirection: "row",
        gap: 8,
        paddingHorizontal: 12,
        paddingVertical: 10,
      }}
    >
      {loading ? (
        <ActivityIndicator color={tokens.mutedForeground} accessibilityLabel={t`Loading…`} />
      ) : null}
      <Text style={{ color: tokens.mutedForeground, fontSize: 13 }}>
        {t`Load earlier messages`}
      </Text>
    </Pressable>
  );
}

/** Floats over the column's trailing corner, with a dot while newer messages wait below. */
export function JumpToLatestButton({
  bottomInset,
  insetEnd,
  unread,
  onPress,
}: {
  bottomInset: number;
  /** Distance from the trailing screen edge to the chat column. */
  insetEnd: number;
  unread: boolean;
  onPress: () => void;
}) {
  const tokens = mobileTokens();
  const { t } = useLingui();
  return (
    <View style={{ position: "absolute", end: insetEnd, bottom: bottomInset + 12 }}>
      <ScrollToBottomButton
        accessibilityLabel={unread ? t`Jump to latest, new messages` : t`Jump to latest`}
        onPress={onPress}
      />
      {unread ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            top: 3,
            end: 3,
            width: 8,
            height: 8,
            borderRadius: 4,
            backgroundColor: tokens.primary,
          }}
        />
      ) : null}
    </View>
  );
}

/** Floating top-center pill that jumps to the first unread message of this visit. */
export function UnreadJumpPill({
  topInset,
  columnPadding,
  onPress,
}: {
  topInset: number;
  columnPadding: ThreadColumnPadding;
  onPress: () => void;
}) {
  const tokens = mobileTokens();
  const { t } = useLingui();

  return (
    <View
      pointerEvents="box-none"
      style={[
        pillStyles.wrapper,
        {
          top: topInset,
          start: columnPadding.paddingStart,
          end: columnPadding.paddingEnd,
        },
      ]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t`Jump to new messages`}
        hitSlop={6}
        onPress={onPress}
        style={({ pressed }) => [pillStyles.pressable, { opacity: pressed ? 0.6 : 1 }]}
      >
        <GlassSurface
          shape="capsule"
          style={pillStyles.pill}
          fallbackStyle={[
            pillStyles.fallback,
            {
              backgroundColor: tokens.glassFill,
              borderColor: tokens.glassStroke,
              shadowColor: tokens.foreground,
            },
          ]}
        >
          <NativeSymbol ios="arrow.up" android="arrow-up" size={14} color={tokens.foreground} />
          <Text numberOfLines={1} style={[pillStyles.label, { color: tokens.foreground }]}>
            {t`New messages`}
          </Text>
        </GlassSurface>
      </Pressable>
    </View>
  );
}

const pillStyles = StyleSheet.create({
  wrapper: { position: "absolute", alignItems: "center" },
  pressable: { borderRadius: 999, maxWidth: "100%" },
  pill: {
    borderRadius: 999,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 34,
    paddingHorizontal: 14,
    paddingVertical: 7,
  },
  fallback: {
    borderWidth: StyleSheet.hairlineWidth,
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.12,
    shadowRadius: 4,
    elevation: 2,
  },
  label: { ...typeScale.caption, fontWeight: fontWeight.medium, flexShrink: 1 },
});
