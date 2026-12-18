import { createContext, useContext } from "react";
import type { SharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { CallKeyboardContext } from "../calls/call-keyboard-context";

export const ThreadDockHeightContext = createContext<SharedValue<number> | null>(null);

export function useContentBottomInset(): number {
  const rootOwnsBottom = useContext(CallKeyboardContext);
  const insets = useSafeAreaInsets();
  return rootOwnsBottom ? 0 : insets.bottom;
}
