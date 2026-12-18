import { z } from "zod";

/** Finished features each account opts into from Settings, so they stay out of everyone's way. */
export const LAB_FEATURES = [
  "mail",
  "calendar",
  "board",
  "collections",
  "projects",
  "brief_updates",
] as const;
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
  readonly id: LabFeature;
  readonly webPath: `/app/${string}`;
  readonly mobilePath?: `/${string}`;
};

/** Workspace apps in their fixed rail and menu order. */
export const WORKSPACE_APPS = [
  { id: "mail", webPath: "/app/mail", mobilePath: "/mail" },
  { id: "calendar", webPath: "/app/calendar", mobilePath: "/calendar" },
  { id: "board", webPath: "/app/board", mobilePath: "/board" },
  { id: "collections", webPath: "/app/collections", mobilePath: "/collections" },
  { id: "projects", webPath: "/app/projects" },
] as const satisfies readonly WorkspaceAppDescriptor[];

export type WorkspaceAppId = (typeof WORKSPACE_APPS)[number]["id"];
export type MobileWorkspaceAppId = Extract<
  (typeof WORKSPACE_APPS)[number],
  { readonly mobilePath: string }
>["id"];
export type MobileWorkspaceAppDescriptor = Extract<
  (typeof WORKSPACE_APPS)[number],
  { readonly mobilePath: string }
>;

export function enabledWorkspaceApps(
  labs: readonly string[] | null | undefined,
  surface: "mobile",
): readonly MobileWorkspaceAppDescriptor[];
export function enabledWorkspaceApps(
  labs: readonly string[] | null | undefined,
  surface?: "web",
): readonly WorkspaceAppDescriptor[];
export function enabledWorkspaceApps(
  labs: readonly string[] | null | undefined,
  surface: "web" | "mobile" = "web",
): readonly WorkspaceAppDescriptor[] {
  return WORKSPACE_APPS.filter(
    (app) => hasLab(labs, app.id) && (surface !== "mobile" || "mobilePath" in app),
  );
}
