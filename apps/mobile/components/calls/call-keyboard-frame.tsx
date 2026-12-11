import type { ReactNode } from "react";
import { Platform } from "react-native";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { useThreadKeyboard } from "../../lib/thread/scroll/thread-keyboard";

// Keeps the call card above the keyboard during a call. Reusing useThreadKeyboard drives
// paddingBottom directly (so it always resets to 0 on Fabric) and settles missed hides.
export function CallKeyboardFrame({ call, children }: { call: boolean; children: ReactNode }) {
  const keyboard = useThreadKeyboard({ restoreOnFocus: Platform.OS === "android" });
  const padding = useAnimatedStyle(() => ({
    paddingBottom: call ? keyboard.height.value : 0,
  }));

  return <Animated.View style={[{ flex: 1 }, padding]}>{children}</Animated.View>;
}
