import { useEffect, useRef } from "react";
import { BackHandler } from "react-native";

/** Handles the hardware Back button while active, returning true so it does not leave the screen. */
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
