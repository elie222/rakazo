import { describe, expect, it } from "vitest";
import { eventMatches } from "./bot-event-match";

describe("eventMatches", () => {
  it("shows what the event held in each field a filter asked for", () => {
    const receiver = {
      routines: [
        { id: "r_1", name: "Report", where: { status: ["full"], "disk.mount": ["/"] } },
        { id: "r_2", name: "Log", where: null },
      ],
    };
    expect(eventMatches(receiver, { status: "full", disk: { mount: "/" } })).toEqual([
      { field: "status", key: "status", wanted: ["full"], actual: "full" },
      { field: "disk.mount", key: "disk", wanted: ["/"], actual: "/" },
    ]);
  });

  it("leaves out a value the event did not carry", () => {
    expect(
      eventMatches({ routines: [{ id: "r_1", name: "Report", where: { status: ["full"] } }] }, {}),
    ).toEqual([{ field: "status", key: "status", wanted: ["full"] }]);
  });
});
