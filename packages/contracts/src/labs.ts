import { z } from "zod";

/** Finished features each account opts into from Settings, so they stay out of everyone's way. */
export const LAB_FEATURES = ["dashboard", "mail", "calendar"] as const;
export const LabFeatureSchema = z.enum(LAB_FEATURES);
export type LabFeature = z.infer<typeof LabFeatureSchema>;

/** The saved list, keeping only features this release still knows. */
export function parseLabs(stored: readonly string[] | null | undefined): LabFeature[] {
  return LAB_FEATURES.filter((feature) => stored?.includes(feature));
}

/** The account's own choices plus the features its deployment turns on for everyone. */
export function resolveLabs(
  stored: readonly string[] | null | undefined,
  deployment: readonly LabFeature[] = [],
): LabFeature[] {
  return LAB_FEATURES.filter((feature) => deployment.includes(feature) || hasLab(stored, feature));
}

export function hasLab(stored: readonly string[] | null | undefined, feature: LabFeature) {
  return Boolean(stored?.includes(feature));
}

export function withLab(
  stored: readonly string[] | null | undefined,
  feature: LabFeature,
  enabled: boolean,
): LabFeature[] {
  return LAB_FEATURES.filter((lab) => (lab === feature ? enabled : hasLab(stored, lab)));
}

/** Updates one feature on the stored array while keeping every other key, including unknown ones. */
export function toggleStoredLab(
  stored: readonly string[] | null | undefined,
  feature: LabFeature,
  enabled: boolean,
): string[] {
  const rest = (stored ?? []).filter((lab) => lab !== feature);
  return enabled ? [...rest, feature] : rest;
}

export type WorkspaceAppDescriptor = {
  readonly id: WorkspaceAppId;
  readonly webPath: `/app/${string}`;
  readonly mobilePath: `/${string}`;
};

/** Workspace apps in their fixed rail and menu order. */
export const WORKSPACE_APPS = [
  { id: "dashboard", webPath: "/app/dashboard", mobilePath: "/dashboard" },
  { id: "mail", webPath: "/app/mail", mobilePath: "/mail" },
  { id: "calendar", webPath: "/app/calendar", mobilePath: "/calendar" },
  { id: "collections", webPath: "/app/collections", mobilePath: "/collections" },
] as const;

export type WorkspaceAppId = (typeof WORKSPACE_APPS)[number]["id"];

export function enabledWorkspaceApps(
  labs: readonly string[] | null | undefined,
  options?: { showCollections?: boolean },
): readonly WorkspaceAppDescriptor[] {
  return WORKSPACE_APPS.filter((app) =>
    app.id === "collections" ? Boolean(options?.showCollections) : hasLab(labs, app.id),
  );
}
