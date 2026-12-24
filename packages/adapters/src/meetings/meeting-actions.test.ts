import { describe, expect, it } from "vitest";
import { meetingActionTools, meetingCallRefusal } from "./meeting-actions.js";

describe("meeting actions", () => {
  it("offer only the tools of the actions a Space allows", () => {
    expect(meetingActionTools([])).toEqual(new Set());
    expect(meetingActionTools(["web_search", "send_email"])).toEqual(
      new Set(["web_search", "web_fetch", "send_email"]),
    );
  });

  it("refuse any tool outside the allowed actions", () => {
    expect(meetingCallRefusal(["web_search"], "web_search", { query: "x" })).toBeUndefined();
    expect(meetingCallRefusal(["web_search"], "send_email", {})).toMatch(/not allowed/);
    expect(meetingCallRefusal([], "computer_shell", {})).toMatch(/not allowed/);
  });

  it("check each calendar action against its own permission", () => {
    expect(meetingCallRefusal(["read_calendar"], "workspace_calendar", {})).toBeUndefined();
    expect(
      meetingCallRefusal(["read_calendar"], "workspace_calendar", { action: "create" }),
    ).toMatch(/create is not allowed/);
    expect(
      meetingCallRefusal(["create_calendar_event"], "workspace_calendar", { action: "create" }),
    ).toBeUndefined();
    expect(
      meetingCallRefusal(["create_calendar_event"], "workspace_calendar", { action: "range" }),
    ).toMatch(/range is not allowed/);
    // Changing or deleting an existing entry is never a meeting action.
    for (const action of ["update", "delete"]) {
      expect(
        meetingCallRefusal(["read_calendar", "create_calendar_event"], "workspace_calendar", {
          action,
        }),
      ).toMatch(/not allowed/);
    }
  });
});
