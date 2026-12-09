import { useTimeout } from "@rakazo/chat-ui/hooks";
import { useState } from "react";
import {
  KeyboardController,
  useKeyboardContext,
  useKeyboardHandler,
  useReanimatedFocusedInput,
} from "react-native-keyboard-controller";
import { useAnimatedReaction, useSharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";

/** Longer than the keyboard's hide animation. */
export const KEYBOARD_SETTLE_MS = 600;

/**
 * The keyboard's progress and height for the thread, frame by frame.
 * The keyboard library can miss a hide (leaving the composer floating mid-screen over empty
 * space), and disabling its KeyboardAvoidingView leaves stale padding behind on Fabric. Driving
 * paddingBottom directly from `height` and zeroing both `height` and `progress` once nothing has
 * been focused for longer than a hide takes always clears the space. Android sends no keyboard
 * event when an input focuses while its keyboard is already up, so focusing restores the live
 * context height there.
 */
export function useThreadKeyboard({ restoreOnFocus = false }: { restoreOnFocus?: boolean } = {}) {
  const {
    reanimated: { height: contextHeight },
  } = useKeyboardContext();
  const initiallyVisible = KeyboardController.isVisible();
  const initialHeight = initiallyVisible
    ? Math.max(KeyboardController.state().height, -contextHeight.value)
    : 0;
  const progress = useSharedValue(initiallyVisible ? 1 : 0);
  const height = useSharedValue(initialHeight);
  const [focused, setFocused] = useState(false);
  // Bumped when a keyboard transition opens or ends above zero so the settle wait restarts
  // even if no input was focused beforehand (for example when a sheet closes).
  const [settleKey, setSettleKey] = useState(0);
  const bumpSettle = () => setSettleKey((key) => key + 1);

  useKeyboardHandler(
    {
      onStart: (event) => {
        "worklet";
        if (event.progress > 0 || event.height > 0) scheduleOnRN(bumpSettle);
      },
      onMove: (event) => {
        "worklet";
        progress.value = event.progress;
        height.value = event.height;
      },
      onInteractive: (event) => {
        "worklet";
        progress.value = event.progress;
        height.value = event.height;
      },
      onEnd: (event) => {
        "worklet";
        progress.value = event.progress;
        height.value = event.height;
        if (event.progress > 0 || event.height > 0) scheduleOnRN(bumpSettle);
      },
    },
    [],
  );

  useTimeout(
    () => {
      if (progress.value === 0 && height.value === 0) return;
      progress.value = 0;
      height.value = 0;
    },
    focused ? null : KEYBOARD_SETTLE_MS,
    settleKey,
  );

  const { input } = useReanimatedFocusedInput();
  useAnimatedReaction(
    () => input.value !== null,
    (current, previous) => {
      if (current === previous) return;
      scheduleOnRN(setFocused, current);
      if (restoreOnFocus && current && height.value === 0 && contextHeight.value < 0) {
        height.value = -contextHeight.value;
        progress.value = 1;
      }
    },
  );

  return { progress, height };
}
