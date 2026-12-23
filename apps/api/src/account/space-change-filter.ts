import type { Actor, SpaceChangeKind } from "@rakazo/contracts";

/** Changes a client follows on their own scope, not with the rest of its Space's. */
export type SpecialSpaceChange = Extract<
  SpaceChangeKind,
  | "meetingCalendar"
  | "nativeCalendar"
  | "deviceWork"
  | "pages"
  | "deploymentModel"
  | "preferences"
  | "integrationInventory"
  | "vault"
>;

/** Whether a client following `special`, or its Space when unset, hears this change. */
export function hearsSpaceChange(
  spaceChange: SpaceChangeKind,
  special: SpecialSpaceChange | undefined,
  context: { actor: Actor; desktopDevice?: boolean },
  env: { desktopHostChoiceEnabled?: boolean } | undefined,
): boolean {
  if (spaceChange === "localResources" && !env?.desktopHostChoiceEnabled) return false;
  return special
    ? spaceChange === special ||
        (special === "preferences" && spaceChange === "memory") ||
        (special === "deploymentModel" &&
          (spaceChange === "botTemplates" ||
            spaceChange === "localResources" ||
            (spaceChange === "computerUpdates" &&
              context.desktopDevice === true &&
              context.actor.isDeploymentOwner &&
              env?.desktopHostChoiceEnabled === true)))
    : spaceChange !== "meetingCalendar" &&
        spaceChange !== "nativeCalendar" &&
        spaceChange !== "deviceWork" &&
        spaceChange !== "pages" &&
        spaceChange !== "deploymentModel" &&
        spaceChange !== "botTemplates" &&
        spaceChange !== "preferences" &&
        spaceChange !== "integrationInventory" &&
        spaceChange !== "vault";
}
