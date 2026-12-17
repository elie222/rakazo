import { useEffect, useState } from "react";
import { Platform } from "react-native";
import { androidInstallSource } from "../platform/install-source";

// Google Play allows no payment outside its own billing, so on Android only sideloaded APKs sell plans.
let known: boolean | null = Platform.OS === "android" ? null : true;
let reading: Promise<boolean> | null = null;

/** Whether this install may sell plans. False until an Android install source is read. */
export function usePurchasesAllowed(): boolean {
  const [allowed, setAllowed] = useState(known ?? false);
  useEffect(() => {
    if (known !== null) return;
    reading ??= androidInstallSource().then((source) => (known = source === "apk"));
    let mounted = true;
    void reading.then((next) => {
      if (mounted) setAllowed(next);
    });
    return () => {
      mounted = false;
    };
  }, []);
  return allowed;
}
