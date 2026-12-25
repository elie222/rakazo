import { describe, expect, it } from "vitest";
import { enabledWorkspaceApps, toggleStoredLab, WORKSPACE_APPS } from "./labs.js";

describe("labs helpers", () => {
  it("toggleStoredLab updates only the named feature while preserving unknown keys", () => {
    expect(toggleStoredLab(["future_mail", "brief_updates"], "board", true)).toEqual([
      "future_mail",
      "brief_updates",
      "board",
    ]);
    expect(toggleStoredLab(["future_mail", "board", "brief_updates"], "board", false)).toEqual([
      "future_mail",
      "brief_updates",
    ]);
    expect(toggleStoredLab(["board", "future_calendar"], "board", true)).toEqual([
      "future_calendar",
      "board",
    ]);
  });

  it("enabledWorkspaceApps returns enabled apps in fixed WORKSPACE_APPS order", () => {
    expect(enabledWorkspaceApps([])).toEqual([]);
    expect(enabledWorkspaceApps(["brief_updates"])).toEqual([]);
    expect(enabledWorkspaceApps(["board"])).toEqual([WORKSPACE_APPS[2]]);
    expect(
      enabledWorkspaceApps(["calendar", "board", "mail"], { showCollections: true }),
    ).toEqual(WORKSPACE_APPS);
    expect(enabledWorkspaceApps(["calendar", "board", "mail"])).toEqual(WORKSPACE_APPS.slice(0, 3));
    expect(WORKSPACE_APPS.map((app) => app.id)).toEqual([
      "mail",
      "calendar",
      "board",
      "collections",
    ]);
  });
});
