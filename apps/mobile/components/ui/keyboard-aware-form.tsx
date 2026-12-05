import type { ComponentProps } from "react";
import { useContext } from "react";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { CallKeyboardContext } from "../../lib/calls/call-keyboard-context";

/**
 * A form's scroll view that keeps the focused field, and the caret inside a growing multiline
 * one, above the keyboard on iOS and Android. While call controls share the keyboard space the
 * root already lifts the screen, so this steps aside.
 */
export function KeyboardAwareForm(props: ComponentProps<typeof KeyboardAwareScrollView>) {
  const rootAvoidsKeyboard = useContext(CallKeyboardContext);
  return (
    <KeyboardAwareScrollView
      bottomOffset={24}
      keyboardShouldPersistTaps="handled"
      enabled={!rootAvoidsKeyboard}
      {...props}
    />
  );
}
