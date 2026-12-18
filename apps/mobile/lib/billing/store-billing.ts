import { useEffect, useState } from "react";
import { Platform } from "react-native";
import { sellsPlans } from "../platform/install-source";

let known: boolean | null = Platform.OS === "android" ? null : true;
let reading: Promise<boolean> | null = null;

/** Whether this install may open web checkout. False until an Android install source is read. */
export function usePurchasesAllowed(): boolean {
  const [allowed, setAllowed] = useState(known ?? false);
  useEffect(() => {
    if (known !== null) return;
    reading ??= sellsPlans(Platform.OS).then((next) => (known = next));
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
