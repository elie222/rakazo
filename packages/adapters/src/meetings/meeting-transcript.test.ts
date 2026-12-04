import { describe, expect, it } from "vitest";
import { meetingAttendeesForModel, readMeetingAttendance } from "./meeting-transcript.js";

describe("meeting attendance", () => {
  it("treats stored attendance it cannot read as unknown, not as nobody", () => {
    expect(readMeetingAttendance("meeting-1", "not json")).toBeNull();
    expect(readMeetingAttendance("meeting-1", JSON.stringify([{ name: "Alex" }]))).toBeNull();
    expect(readMeetingAttendance("meeting-1", null)).toBeNull();
  });

  it("gives the model each stay on the transcript's clock", () => {
    expect(
      meetingAttendeesForModel({
        attendees: [
          { name: "Alex Rivera", host: true, intervals: [{ joinedMs: 0 }] },
          { name: "Jordan Lee", intervals: [{ joinedMs: 312_000, leftMs: 1_140_000 }] },
        ],
        complete: false,
      }),
    ).toEqual({
      attendees: [
        { name: "Alex Rivera", host: true, in_call: ["0:00-end"] },
        { name: "Jordan Lee", in_call: ["5:12-19:00"] },
      ],
      attendees_complete: false,
    });
  });
});
