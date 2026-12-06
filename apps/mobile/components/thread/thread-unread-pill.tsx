import { useLingui } from "@lingui/react/macro";
import { StyleSheet } from "react-native";
import Animated, { FadeIn, FadeOut, ReduceMotion } from "react-native-reanimated";
import { UnreadJumpPill } from "../inbox/unread-jump-pill";

const entering = FadeIn.duration(180).reduceMotion(ReduceMotion.System);
const exiting = FadeOut.duration(160).reduceMotion(ReduceMotion.System);

/** Floating top pill that jumps up to the first unread message of the open visit. */
export function ThreadUnreadJumpPill({
  top,
  loading = false,
  onPress,
}: {
  top: number;
  loading?: boolean;
  onPress: () => void;
}) {
  const { t } = useLingui();
  return (
    <Animated.View
      testID="thread-unread-jump-pill"
      pointerEvents="box-none"
      entering={entering}
      exiting={exiting}
      style={[styles.container, { top }]}
    >
      <UnreadJumpPill
        direction="above"
        label={t`New messages`}
        accessibilityLabel={t`Jump to new messages`}
        loading={loading}
        onPress={onPress}
      />
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  container: {
    position: "absolute",
    start: 0,
    end: 0,
    alignItems: "center",
  },
});
