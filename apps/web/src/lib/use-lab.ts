import type { LabFeature, WorkspaceAppDescriptor } from "@rakazo/contracts";
import { enabledWorkspaceApps } from "@rakazo/contracts";
import { useMemo, useSyncExternalStore } from "react";
import { getLabs, subscribeLabs } from "./bootstrap";

const EMPTY_LABS: readonly LabFeature[] = [];

/** Whether a Labs feature is on right now, for useLab and async route decisions between renders. */
export function readLabSnapshot(feature: LabFeature): boolean {
  return getLabs().includes(feature);
}

/** Whether the account has a Labs feature on, following a Labs save made while the screen is open. */
export function useLab(feature: LabFeature) {
  return useSyncExternalStore(
    subscribeLabs,
    () => readLabSnapshot(feature),
    () => false,
  );
}

/** Enabled workspace apps in their fixed order, following Labs changes while the screen is open. */
export function useWorkspaceApps(showCollections = false): readonly WorkspaceAppDescriptor[] {
  const key = useSyncExternalStore(
    subscribeLabs,
    () => getLabs().join(","),
    () => "",
  );
  return useMemo(
    () =>
      enabledWorkspaceApps(key ? (key.split(",") as LabFeature[]) : EMPTY_LABS, {
        showCollections,
      }),
    [key, showCollections],
  );
}
