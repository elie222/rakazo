import { useLingui } from "@lingui/react/macro";
import { useEffect, useSyncExternalStore } from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Platform,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { FullWindowOverlay } from "react-native-screens";
import { currentSessionGeneration, subscribeSessionGeneration } from "../../lib/api/session";
import { hasPendingBotDeletion, subscribeBotDeletion } from "../../lib/bots/bot-lifecycle";
import { useMobileTokens } from "../../lib/native/native";

export function BotDeletionProgress({ bottomControlsHeight }: { bottomControlsHeight: number }) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const { bottom } = useSafeAreaInsets();
  useSyncExternalStore(subscribeSessionGeneration, currentSessionGeneration);
  const pending = useSyncExternalStore(subscribeBotDeletion, hasPendingBotDeletion);
  const label = t`Deleting…`;
  useEffect(() => {
    if (pending && Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(label);
  }, [label, pending]);
  if (!pending) return null;

  const status = (
    <View
      pointerEvents="none"
      style={[styles.position, { bottom: Math.max(bottom + 64, bottomControlsHeight + 12) }]}
    >
      <View style={[styles.pill, { backgroundColor: tokens.card, borderColor: tokens.border }]}>
        <ActivityIndicator color={tokens.foreground} accessible={false} />
        <Text accessibilityLiveRegion="polite" style={{ color: tokens.foreground }}>
          {label}
        </Text>
      </View>
    </View>
  );
  // The Archived chats screen can be presented in a native settings sheet.
  return Platform.OS === "ios" ? (
    <FullWindowOverlay unstable_accessibilityContainerViewIsModal={false}>
      {status}
    </FullWindowOverlay>
  ) : (
    status
  );
}

const styles = StyleSheet.create({
  position: { position: "absolute", left: 16, right: 16, alignItems: "center", zIndex: 100 },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 24,
  },
});
