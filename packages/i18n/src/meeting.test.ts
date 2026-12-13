import { i18n } from "@lingui/core";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { meetingAttendeesLabel, transcriptTime } from "./meeting";

beforeAll(() => {
  i18n.activate("en");
});
afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([
  [0, "0:00"],
  [-5_000, "0:00"],
  [65_999, "1:05"],
  [3_599_000, "59:59"],
  [3_600_000, "1:00:00"],
  [3_723_000, "1:02:03"],
  [36_005_000, "10:00:05"],
])("shows %i ms into a meeting as %s", (offsetMs, expected) => {
  expect(transcriptTime(offsetMs)).toBe(expected);
});

it("names attendees and says when the list may be partial", () => {
  const attendees = [{ name: "Alex" }, { name: "Sam" }, { name: "Jordan" }];
  expect(meetingAttendeesLabel({ attendees, attendeesComplete: true }, "en")).toBe(
    "Attended by Alex, Sam, and Jordan",
  );
  expect(meetingAttendeesLabel({ attendees, attendeesComplete: false }, "en")).toBe(
    "Attended by Alex, Sam, and Jordan and possibly others",
  );
  expect(meetingAttendeesLabel({ attendees: [], attendeesComplete: false })).toBeUndefined();
});

it("still names attendees on an engine without Intl.ListFormat", () => {
  vi.stubGlobal("Intl", { ...Intl, ListFormat: undefined });
  const attendees = [{ name: "Alex" }, { name: "Sam" }, { name: "Jordan" }];
  expect(meetingAttendeesLabel({ attendees, attendeesComplete: true }, "en")).toBe(
    "Attended by Alex, Sam and Jordan",
  );
  expect(meetingAttendeesLabel({ attendees: [{ name: "Alex" }], attendeesComplete: true })).toBe(
    "Attended by Alex",
  );
});
