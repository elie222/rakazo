import type { ReactNode } from "react";
import { Platform } from "react-native";
import { KeyboardAvoidingView, useKeyboardContext } from "react-native-keyboard-controller";
import Animated, { useAnimatedStyle } from "react-native-reanimated";

/**
 * Keeps the call card and player bar above the keyboard while a call is active.
 *
 * On Android Fabric, toggling `KeyboardAvoidingView`'s `enabled` prop to `false` returns `{}`
 * from its animated style, which leaves the previous `paddingBottom` applied after the call ends
 * with the keyboard open. Driving Android's padding explicitly with `0` when inactive ensures the
 * root container returns to full height.
 */
export function CallKeyboardFrame({ call, children }: { call: boolean; children: ReactNode }) {
  const isAndroid = Platform.OS === "android";
  const {
    reanimated: { height: keyboardHeight },
  } = useKeyboardContext();
  const androidPadding = useAnimatedStyle(() => ({
    paddingBottom: isAndroid && call ? -keyboardHeight.value : 0,
  }));

  return (
    <Animated.View style={[{ flex: 1 }, androidPadding]}>
      <KeyboardAvoidingView enabled={!isAndroid && call} behavior="padding" style={{ flex: 1 }}>
        {children}
      </KeyboardAvoidingView>
    </Animated.View>
  );
}
