import type { ReactNode } from "react";
import { Platform } from "react-native";
import { KeyboardAvoidingView, useKeyboardContext } from "react-native-keyboard-controller";
import Animated, { useAnimatedStyle } from "react-native-reanimated";

// Keeps the call card above the keyboard during a call. On Android, disabling
// KeyboardAvoidingView leaves its last padding behind, so Android drives the padding itself.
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
