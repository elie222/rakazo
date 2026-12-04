import type { LabFeature } from "@rakazo/contracts";
import { useSyncExternalStore } from "react";
import { getLabs, subscribeLabs } from "./bootstrap";

/** Whether the account has a Labs feature on, following a Labs save made while the screen is open. */
export function useLab(feature: LabFeature) {
  return useSyncExternalStore(
    subscribeLabs,
    () => getLabs().includes(feature),
    () => false,
  );
}
