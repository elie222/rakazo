import { I18nManager } from "react-native";
import { isRtlText } from "../text-direction";

// iOS shapes each paragraph by its first letter but aligns it, and orders rows, by the app's
// direction. Returns the text's direction when it differs from the app's.
export function contraryDirection(text: string) {
  const rtl = isRtlText(text);
  if (rtl === I18nManager.isRTL) return undefined;
  return rtl ? "rtl" : "ltr";
}
