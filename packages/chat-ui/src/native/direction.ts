import { I18nManager } from "react-native";
import { isRtlText } from "../text-direction";

// iOS shapes each paragraph by its first letter but aligns it, and orders rows, by the app's
// direction. Returns the text's direction when it differs from the app's. Text without a letter
// takes the direction of `context`, such as the whole message a paragraph comes from.
export function contraryDirection(text: string, context = text) {
  const rtl = isRtlText(/\p{L}/u.test(text) ? text : context);
  if (rtl === I18nManager.isRTL) return undefined;
  return rtl ? "rtl" : "ltr";
}
