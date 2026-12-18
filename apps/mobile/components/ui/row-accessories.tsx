import { I18nManager } from "react-native";
import { native } from "../../lib/native/native";
import { NativeSymbol } from "../native/native-symbol";

/** Trailing disclosure chevron for list rows; points down while a section is expanded. */
export function Chevron({ expanded, size = 14 }: { expanded?: boolean; size?: number }) {
  return (
    <NativeSymbol
      android={expanded ? "chevron-down" : I18nManager.isRTL ? "chevron-back" : "chevron-forward"}
      color={native.tertiaryLabel}
      ios={expanded ? "chevron.down" : "chevron.right"}
      size={size}
    />
  );
}

/** Trailing mark on the selected row of a list. */
export function Checkmark() {
  return <NativeSymbol android="checkmark" color={native.label} ios="checkmark" size={16} />;
}
