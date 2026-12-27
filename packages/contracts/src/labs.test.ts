import { describe, expect, it } from "vitest";
import { enabledWorkspaceApps, toggleStoredLab, WORKSPACE_APPS } from "./labs.js";

describe("labs helpers", () => {
  it("toggleStoredLab updates only the named feature while preserving unknown keys", () => {
    expect(toggleStoredLab(["future_mail", "brief_updates"], "calendar", true)).toEqual([
      "future_mail",
      "brief_updates",
      "calendar",
    ]);
    expect(
      toggleStoredLab(["future_mail", "calendar", "brief_updates"], "calendar", false),
    ).toEqual(["future_mail", "brief_updates"]);
    expect(toggleStoredLab(["calendar", "future_calendar"], "calendar", true)).toEqual([
      "future_calendar",
      "calendar",
    ]);
  });

  it("enabledWorkspaceApps returns enabled apps in fixed WORKSPACE_APPS order", () => {
    expect(enabledWorkspaceApps([])).toEqual([]);
    expect(enabledWorkspaceApps(["brief_updates"])).toEqual([]);
    expect(enabledWorkspaceApps(["calendar"])).toEqual([WORKSPACE_APPS[2]]);
    expect(
      enabledWorkspaceApps(["calendar", "mail", "dashboard"], { showCollections: true }),
    ).toEqual(WORKSPACE_APPS);
    expect(enabledWorkspaceApps(["calendar", "mail", "dashboard"])).toEqual(
      WORKSPACE_APPS.slice(0, 3),
    );
    expect(WORKSPACE_APPS.map((app) => app.id)).toEqual([
      "dashboard",
      "mail",
      "calendar",
      "collections",
    ]);
  });
});
