import type { ReactNode } from "react";
import { KeyboardController, useKeyboardHandler } from "react-native-keyboard-controller";
import Animated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";

// Keeps the call card above the keyboard during a call. Driving paddingBottom directly
// ensures it always resets to 0 when the call ends: disabling KeyboardAvoidingView leaves
// its last padding behind on Fabric.
export function CallKeyboardFrame({ call, children }: { call: boolean; children: ReactNode }) {
  const height = useSharedValue(
    KeyboardController.isVisible() ? KeyboardController.state().height : 0,
  );
  useKeyboardHandler(
    {
      onMove: (event) => {
        "worklet";
        height.value = event.height;
      },
      onInteractive: (event) => {
        "worklet";
        height.value = event.height;
      },
      onEnd: (event) => {
        "worklet";
        height.value = event.height;
      },
    },
    [],
  );
  const padding = useAnimatedStyle(() => ({
    paddingBottom: call ? height.value : 0,
  }));

  return <Animated.View style={[{ flex: 1 }, padding]}>{children}</Animated.View>;
}
