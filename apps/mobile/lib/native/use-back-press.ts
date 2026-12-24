import { useEffect, useRef } from "react";
import { BackHandler } from "react-native";

/** While active, Android's Back runs this instead of leaving the screen. */
export function useBackPress(active: boolean, onBack: () => void) {
  const latest = useRef(onBack);
  latest.current = onBack;
  useEffect(() => {
    if (!active) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      latest.current();
      return true;
    });
    return () => subscription.remove();
  }, [active]);
}
