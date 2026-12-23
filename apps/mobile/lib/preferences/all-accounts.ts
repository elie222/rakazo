import { useEffect, useSyncExternalStore } from "react";
import { createDeviceBooleanPreference } from "../composer/device-boolean-preference";

export const allAccounts = createDeviceBooleanPreference("rakazo.inbox.all-accounts", false);

export function useAllAccounts() {
  useEffect(() => {
    void allAccounts.load();
  }, []);
  return useSyncExternalStore(allAccounts.subscribe, allAccounts.get);
}
