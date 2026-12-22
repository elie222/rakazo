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
 * The keyboard's progress and height, frame by frame.
 * The keyboard library can miss a hide (leaving the composer floating mid-screen over empty
 * space), and disabling its KeyboardAvoidingView leaves stale padding behind on Fabric. Driving
 * paddingBottom directly from `height` and zeroing both `height` and `progress` once nothing has
 * been focused for longer than a hide takes always clears the space. Android sends no keyboard
 * event when an input focuses while its keyboard is already up, so focusing restores the live
 * context height there when the keyboard is still visible.
 */
export function useThreadKeyboard({ restoreOnFocus = false }: { restoreOnFocus?: boolean } = {}) {
  const {
    reanimated: { height: contextHeight },
  } = useKeyboardContext();
  const [initial] = useState(() => {
    const visible = KeyboardController.isVisible();
    return {
      progress: visible ? 1 : 0,
      height: visible ? Math.max(KeyboardController.state().height, -contextHeight.value) : 0,
    };
  });
  const progress = useSharedValue(initial.progress);
  const height = useSharedValue(initial.height);
  const focusedWorklet = useSharedValue(false);
  // True while an unfocused settle timer is pending so onMove/onInteractive can rearm once
  // without posting to JS on every frame.
  const settleArmed = useSharedValue(true);
  const [focused, setFocused] = useState(false);
  // Restart on blur even if React batches focus and blur into one commit, or on a late frame.
  const [settleKey, setSettleKey] = useState(0);
  const bumpSettle = () => setSettleKey((key) => key + 1);

  const onFocusChange = (isFocused: boolean) => {
    setFocused(isFocused);
    if (!isFocused) bumpSettle();
    if (
      isFocused &&
      restoreOnFocus &&
      KeyboardController.isVisible() &&
      height.value === 0 &&
      contextHeight.value < 0
    ) {
      height.value = -contextHeight.value;
      progress.value = 1;
    }
  };

  useKeyboardHandler(
    {
      onStart: (event) => {
        "worklet";
        if (
          !focusedWorklet.value &&
          !settleArmed.value &&
          (event.progress > 0 || event.height > 0)
        ) {
          settleArmed.value = true;
          scheduleOnRN(bumpSettle);
        }
      },
      onMove: (event) => {
        "worklet";
        progress.value = event.progress;
        height.value = event.height;
        if (
          !focusedWorklet.value &&
          !settleArmed.value &&
          (event.progress > 0 || event.height > 0)
        ) {
          settleArmed.value = true;
          scheduleOnRN(bumpSettle);
        }
      },
      onInteractive: (event) => {
        "worklet";
        progress.value = event.progress;
        height.value = event.height;
        if (
          !focusedWorklet.value &&
          !settleArmed.value &&
          (event.progress > 0 || event.height > 0)
        ) {
          settleArmed.value = true;
          scheduleOnRN(bumpSettle);
        }
      },
      onEnd: (event) => {
        "worklet";
        progress.value = event.progress;
        height.value = event.height;
        if (
          !focusedWorklet.value &&
          !settleArmed.value &&
          (event.progress > 0 || event.height > 0)
        ) {
          settleArmed.value = true;
          scheduleOnRN(bumpSettle);
        }
      },
    },
    [],
  );

  useTimeout(
    () => {
      if (focusedWorklet.value) return;
      settleArmed.value = false;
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
      focusedWorklet.value = current;
      // Losing focus starts useTimeout; gaining focus cancels it.
      settleArmed.value = !current;
      scheduleOnRN(onFocusChange, current);
    },
  );

  return { progress, height };
}
