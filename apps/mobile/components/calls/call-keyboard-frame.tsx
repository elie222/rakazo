import type { ReactNode } from "react";
import { Platform } from "react-native";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useMobileTokens } from "../../lib/native/native";
import { useThreadKeyboard } from "../../lib/thread/scroll/thread-keyboard";

// Keeps the call card above the keyboard during a call. Reusing useThreadKeyboard drives
// paddingBottom directly (so it always resets to 0 on Fabric) and settles missed hides.
// Subtracting the bottom safe-area inset avoids doubling it with the card's own marginBottom
// while the keyboard already covers the home indicator.
export function CallKeyboardFrame({ call, children }: { call: boolean; children: ReactNode }) {
  const tokens = useMobileTokens();
  const { bottom } = useSafeAreaInsets();
  const keyboard = useThreadKeyboard({ restoreOnFocus: Platform.OS === "android" });
  const padding = useAnimatedStyle(() => ({
    paddingBottom: call ? Math.max(0, keyboard.height.value - bottom) : 0,
  }));

  return (
    <Animated.View style={[{ flex: 1, backgroundColor: tokens.background }, padding]}>
      {children}
    </Animated.View>
  );
}
